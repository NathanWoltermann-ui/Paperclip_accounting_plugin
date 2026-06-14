import {
  randomUUID,
} from "node:crypto";
import {
  definePlugin,
  runWorker,
  type PluginApiRequestInput,
  type PluginContext,
  type ToolResult,
  type ToolRunContext,
} from "@paperclipai/plugin-sdk";
import manifest, { ACCOUNTING_TOOL_DECLARATIONS } from "./manifest.js";
import { identifyDuplicateBankStatementLines } from "./duplicate-bank-lines.js";
import { approveApCoding, approveBankReconciliation } from "./guarded-actions.js";
import { approveDuplicateBankStatementLineDeletion } from "./guarded-deletion.js";
import { createCloseWorkpaperSpec } from "./workpapers.js";
import {
  createAccountingRecommendation,
  duplicateCandidateToRecommendation,
} from "./recommendations.js";
import type {
  AccountingAuditSink,
  AccountingRecommendation,
  ApCodingPayload,
  BankStatementLine,
  BankReconciliationPayload,
  DuplicateBankStatementLinePayload,
  GuardedAccountingApprovalResult,
  GuardedDuplicateDeletionResult,
  IdempotencyStore,
  OdooActionResult,
  OdooAccountingClient,
  OdooApCodingClient,
  OdooDeleteResult,
  OdooMutationContext,
  OdooReconciliationClient,
  RecommendationType,
  VendorBill,
  WorkpaperRecord,
  WorkpaperSpec,
} from "./types.js";

const RECOMMENDATION_ENTITY_TYPE = "accounting_recommendation";
const WORKPAPER_ENTITY_TYPE = "accounting_workpaper";

const plugin = definePlugin({
  async setup(ctx) {
    for (const declaration of ACCOUNTING_TOOL_DECLARATIONS) {
      if (declaration.name.startsWith("odoo.read_")) {
        ctx.tools.register(declaration.name, declaration, (params, runCtx) => runOdooReadTool(ctx, declaration.name, params, runCtx));
        continue;
      }

      if (declaration.name === "accounting.identify_duplicate_bank_statement_lines") {
        ctx.tools.register(declaration.name, declaration, async (params, runCtx) => {
          const body = asRecord(params);
          const statementLines = parseStatementLines(body.statementLines);
          const candidates = identifyDuplicateBankStatementLines(statementLines, {
            clientId: stringField(body.clientId),
            bankAccountId: stringField(body.bankAccountId),
            journalId: stringField(body.journalId),
            dateFrom: stringField(body.dateFrom),
            dateTo: stringField(body.dateTo),
            nearDateWindowDays: numberField(body.nearDateWindowDays),
            minimumTextSimilarity: numberField(body.minimumTextSimilarity),
          });
          await ctx.activity.log({
            companyId: runCtx.companyId,
            message: `Identified ${candidates.length} duplicate bank statement line candidate groups`,
            entityType: "accounting_duplicate_detection",
            entityId: stringField(body.clientId) ?? runCtx.companyId,
            metadata: { candidateCount: candidates.length },
          });
          return {
            content: JSON.stringify({ candidates }, null, 2),
            data: { candidates },
          };
        });
        continue;
      }

      if (declaration.name === "recommendation.create") {
        ctx.tools.register(declaration.name, declaration, async (params, runCtx) => {
          const recommendation = await createAndStoreRecommendation(ctx, asRecord(params), {
            type: "agent",
            agentId: runCtx.agentId,
            runId: runCtx.runId,
          }, runCtx.companyId);
          return {
            content: `Created accounting recommendation ${recommendation.id} for staff review.`,
            data: { recommendation },
          };
        });
        continue;
      }

      if (declaration.name === "workpaper.create_google_sheet") {
        ctx.tools.register(declaration.name, declaration, (params, runCtx) => runWorkpaperTool(ctx, params, runCtx));
      }
    }

    ctx.data.register("recommendations", async (params) => {
      const companyId = stringField(params.companyId);
      if (!companyId) throw new Error("companyId is required");
      return listRecommendations(ctx, companyId);
    });

    ctx.data.register("workpapers", async (params) => {
      const companyId = stringField(params.companyId);
      if (!companyId) throw new Error("companyId is required");
      return listWorkpapers(ctx, companyId);
    });

    ctx.actions.register("find-duplicate-bank-statement-lines", async (params, actionCtx) => {
      const companyId = stringField(params.companyId);
      const clientId = stringField(params.clientId);
      if (!companyId || !clientId) throw new Error("companyId and clientId are required");
      return createDuplicateRecommendations(ctx, {
        companyId,
        clientId,
        statementLines: parseStatementLines(params.statementLines),
        actor: actionCtx.actor.userId
          ? { type: "staff" as const, userId: actionCtx.actor.userId }
          : { type: "system" as const, reason: "plugin_action" },
      });
    });

    ctx.actions.register("create-agent-request", async (params, actionCtx) => {
      const companyId = stringField(params.companyId);
      const clientId = stringField(params.clientId);
      const intent = stringField(params.intent);
      if (!companyId || !clientId || !intent) throw new Error("companyId, clientId, and intent are required");
      return createAgentRequest(ctx, {
        companyId,
        clientId,
        intent,
        params,
        userId: actionCtx.actor.userId,
      });
    });
  },

  async onApiRequest(input: PluginApiRequestInput) {
    if (input.routeKey === "agent-request") {
      const body = asRecord(input.body);
      const intent = stringField(body.intent);
      const clientId = stringField(body.clientId);
      if (!intent || !clientId) {
        return { status: 400, body: { error: "intent and clientId are required" } };
      }

      if (intent === "find_duplicate_bank_statement_lines" && Array.isArray(body.statementLines)) {
        return {
          status: 201,
          body: await createDuplicateRecommendations(ctxFromInput(input), {
            companyId: input.companyId,
            clientId,
            statementLines: parseStatementLines(body.statementLines),
            actor: input.actor.userId
              ? { type: "staff" as const, userId: input.actor.userId }
              : { type: "system" as const, reason: "api_agent_request" },
          }),
        };
      }

      return {
        status: 201,
        body: await createAgentRequest(ctxFromInput(input), {
          companyId: input.companyId,
          clientId,
          intent,
          params: body,
          userId: input.actor.userId,
        }),
      };
    }

    if (input.routeKey === "get-recommendation") {
      const recommendation = await getRecommendation(ctxFromInput(input), input.companyId, input.params.recommendationId);
      return recommendation
        ? { body: { recommendation } }
        : { status: 404, body: { error: `Recommendation not found: ${input.params.recommendationId}` } };
    }

    if (input.routeKey === "list-recommendations") {
      return { body: { recommendations: await listRecommendations(ctxFromInput(input), input.companyId) } };
    }

    if (input.routeKey === "approve-recommendation") {
      try {
        const approval = await approveRecommendation(ctxFromInput(input), {
          companyId: input.companyId,
          recommendationId: input.params.recommendationId,
          body: asRecord(input.body),
          userId: input.actor.userId ?? "board",
        });
        return {
          status: approval.result.status === "blocked" ? 409 : 200,
          body: approval,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = message.startsWith("Recommendation not found")
          ? 404
          : message.startsWith("Stale recommendation")
            ? 409
            : message.startsWith("Unsupported approval")
              ? 422
              : 400;
        return { status, body: { error: message } };
      }
    }

    if (input.routeKey === "reject-recommendation") {
      const rejected = await rejectRecommendation(ctxFromInput(input), {
        companyId: input.companyId,
        recommendationId: input.params.recommendationId,
        userId: input.actor.userId ?? "board",
      });
      return { body: { recommendation: rejected } };
    }

    if (input.routeKey === "create-workpaper") {
      try {
        const workpaper = await createWorkpaper(ctxFromInput(input), {
          companyId: input.companyId,
          body: asRecord(input.body),
          userId: input.actor.userId ?? "board",
        });
        return { status: 201, body: { workpaper } };
      } catch (error) {
        return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
      }
    }

    if (input.routeKey === "export-workpaper-xlsx") {
      try {
        const result = await exportWorkpaperXlsx(ctxFromInput(input), {
          companyId: input.companyId,
          workpaperId: input.params.workpaperId,
          userId: input.actor.userId ?? "board",
        });
        return { body: result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          status: message.startsWith("Workpaper not found") ? 404 : 400,
          body: { error: message },
        };
      }
    }

    return {
      status: 404,
      body: { error: `Unknown accounting ops route: ${input.routeKey}` },
    };
  },

  async onHealth() {
    return {
      status: "ok",
      message: "Accounting Ops plugin worker is running",
      details: {
        tools: ACCOUNTING_TOOL_DECLARATIONS.map((tool) => tool.name),
        odooMutatingAgentTools: ACCOUNTING_TOOL_DECLARATIONS
          .map((tool) => tool.name)
          .filter((name) => /^odoo\.(write|delete|unlink|post|reconcile)/.test(name)),
      },
    };
  },
});

let activeContext: PluginContext | null = null;

function ctxFromInput(_input: PluginApiRequestInput): PluginContext {
  if (!activeContext) {
    throw new Error("Accounting Ops plugin context is not initialized");
  }
  return activeContext;
}

const originalSetup = plugin.definition.setup;
plugin.definition.setup = async (ctx) => {
  activeContext = ctx;
  await originalSetup?.(ctx);
};

async function runOdooReadTool(
  ctx: PluginContext,
  toolName: string,
  params: unknown,
  runCtx: ToolRunContext,
): Promise<ToolResult> {
  const body = asRecord(params);
  if (toolName === "odoo.read_bank_statement_lines" && Array.isArray(body.statementLines)) {
    const statementLines = parseStatementLines(body.statementLines);
    return {
      content: JSON.stringify({ statementLines }, null, 2),
      data: { statementLines },
    };
  }
  return callProxy(ctx, {
    proxyUrlConfigKey: "odooReadProxyUrl",
    proxySecretConfigKey: "odooReadProxySecretRef",
    toolName,
    params: body,
    runCtx,
  });
}

async function runWorkpaperTool(ctx: PluginContext, params: unknown, runCtx: ToolRunContext): Promise<ToolResult> {
  const body = asRecord(params);
  const workpaper = asRecord(body.workpaper).tabs
    ? asRecord(body.workpaper) as unknown as WorkpaperSpec
    : createCloseWorkpaperSpec({
      title: stringField(body.title) ?? "Accounting Working Paper",
      clientId: requiredString(body.clientId, "clientId"),
      period: requiredString(body.period, "period"),
      createdBy: { type: "agent", agentId: runCtx.agentId, runId: runCtx.runId },
    });

  return callProxy(ctx, {
    proxyUrlConfigKey: "googleWorkpaperProxyUrl",
    proxySecretConfigKey: "googleWorkpaperProxySecretRef",
    toolName: "workpaper.create_google_sheet",
    params: { ...body, workpaper },
    runCtx,
  });
}

async function callProxy(ctx: PluginContext, input: {
  proxyUrlConfigKey: string;
  proxySecretConfigKey: string;
  toolName: string;
  params: Record<string, unknown>;
  runCtx: ToolRunContext;
}): Promise<ToolResult> {
  const config = await ctx.config.get();
  const proxyUrl = stringField(config[input.proxyUrlConfigKey]);
  if (!proxyUrl) {
    return {
      error: `${input.toolName} proxy is not configured. Set ${input.proxyUrlConfigKey} in plugin settings.`,
    };
  }

  const headers: Record<string, string> = { "content-type": "application/json" };
  const secretRef = stringField(config[input.proxySecretConfigKey]);
  if (secretRef) {
    headers.authorization = `Bearer ${await ctx.secrets.resolve(secretRef)}`;
  }

  const response = await ctx.http.fetch(proxyUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      toolName: input.toolName,
      companyId: input.runCtx.companyId,
      projectId: input.runCtx.projectId,
      agentId: input.runCtx.agentId,
      runId: input.runCtx.runId,
      params: input.params,
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    return { error: `${input.toolName} proxy returned ${response.status}: ${text}` };
  }
  const data = parseJsonOrText(text);
  return {
    content: typeof data === "string" ? data : JSON.stringify(data, null, 2),
    data,
  };
}

async function createDuplicateRecommendations(ctx: PluginContext, input: {
  companyId: string;
  clientId: string;
  statementLines: BankStatementLine[];
  actor: AccountingRecommendation["createdBy"];
}) {
  const candidates = identifyDuplicateBankStatementLines(input.statementLines, { clientId: input.clientId });
  const recommendations = [];
  for (const candidate of candidates) {
    const recommendation = duplicateCandidateToRecommendation({
      companyId: input.companyId,
      clientId: input.clientId,
      candidate,
      lines: input.statementLines,
      createdBy: input.actor,
    });
    recommendations.push(await storeRecommendation(ctx, recommendation));
  }
  await ctx.activity.log({
    companyId: input.companyId,
    message: `Created ${recommendations.length} duplicate bank statement line recommendations`,
    entityType: "accounting_recommendation",
    entityId: input.clientId,
    metadata: { workflowType: "duplicate_bank_statement_line", recommendationCount: recommendations.length },
  });
  return { candidates, recommendations };
}

async function createAgentRequest(ctx: PluginContext, input: {
  companyId: string;
  clientId: string;
  intent: string;
  params: Record<string, unknown>;
  userId?: string | null;
}) {
  const agentKey = agentKeyForIntent(input.intent);
  if (!agentKey) {
    throw new Error(`Unsupported accounting agent request intent: ${input.intent}`);
  }
  const project = await ctx.projects.managed.reconcile("accounting-ai-ops", input.companyId);
  const agent = await ctx.agents.managed.reconcile(agentKey, input.companyId);
  if (!agent.agentId) {
    throw new Error(`Managed accounting agent could not be resolved: ${agentKey}`);
  }

  const issue = await ctx.issues.create({
    companyId: input.companyId,
    projectId: project.projectId ?? undefined,
    title: agentRequestTitle(input.intent, input.clientId),
    description: agentRequestDescription(input),
    status: "todo",
    priority: input.intent === "find_duplicate_bank_statement_lines" ? "high" : "medium",
    assigneeAgentId: agent.agentId,
    billingCode: `accounting-ai:${input.clientId}:${input.intent}`,
    originKind: `plugin:${manifest.id}` as `plugin:${string}`,
    originId: `${input.clientId}:${input.intent}:${Date.now()}`,
    actor: {
      actorUserId: input.userId ?? null,
    },
  });
  const wakeup = await ctx.issues.requestWakeup(issue.id, input.companyId, {
    reason: `accounting-agent-request:${input.intent}`,
    contextSource: "accounting-ops",
    idempotencyKey: `${issue.id}:initial-wakeup`,
    actorUserId: input.userId ?? null,
  });
  await ctx.activity.log({
    companyId: input.companyId,
    message: `Created accounting agent request for ${input.intent}`,
    entityType: "issue",
    entityId: issue.id,
    metadata: {
      clientId: input.clientId,
      intent: input.intent,
      managedAgentKey: agentKey,
      agentId: agent.agentId,
      wakeupQueued: wakeup.queued,
    },
  });
  return {
    issue,
    wakeup,
    managedAgentKey: agentKey,
    agentId: agent.agentId,
    projectId: project.projectId,
  };
}

function agentKeyForIntent(intent: string): string | null {
  switch (intent) {
    case "suggest_ap_coding":
      return "ap-coding-agent";
    case "suggest_bank_reconciliation":
      return "reconciliation-agent";
    case "find_duplicate_bank_statement_lines":
      return "duplicate-bank-line-agent";
    case "create_workpaper":
    case "create_working_paper":
      return "working-paper-agent";
    case "run_month_end_checks":
      return "month-end-check-agent";
    default:
      return null;
  }
}

function agentRequestTitle(intent: string, clientId: string): string {
  switch (intent) {
    case "suggest_ap_coding":
      return `Prepare AP coding recommendations for ${clientId}`;
    case "suggest_bank_reconciliation":
      return `Prepare bank reconciliation recommendations for ${clientId}`;
    case "find_duplicate_bank_statement_lines":
      return `Identify duplicate bank statement lines for ${clientId}`;
    case "create_workpaper":
    case "create_working_paper":
      return `Create accounting working paper for ${clientId}`;
    case "run_month_end_checks":
      return `Run month-end close checks for ${clientId}`;
    default:
      return `Accounting AI request for ${clientId}`;
  }
}

function agentRequestDescription(input: {
  clientId: string;
  intent: string;
  params: Record<string, unknown>;
}) {
  return [
    "Accounting AI request created by the staff dashboard.",
    "",
    `Client ID: ${input.clientId}`,
    `Intent: ${input.intent}`,
    "",
    "Control requirements:",
    "- Use only read-only Odoo tools and recommendation/workpaper tools.",
    "- Do not approve, post, reconcile, code, or delete records in Odoo.",
    "- Include evidence, confidence, and clear suggested actions.",
    "",
    "Request parameters:",
    "```json",
    JSON.stringify(input.params, null, 2),
    "```",
  ].join("\n");
}

async function createAndStoreRecommendation(
  ctx: PluginContext,
  body: Record<string, unknown>,
  createdBy: AccountingRecommendation["createdBy"],
  companyId: string,
) {
  return storeRecommendation(ctx, createAccountingRecommendation({
    companyId,
    clientId: requiredString(body.clientId, "clientId"),
    sourceSystem: stringField(body.sourceSystem) ?? "paperclip",
    sourceRecordType: requiredString(body.sourceRecordType, "sourceRecordType"),
    sourceRecordId: requiredString(body.sourceRecordId, "sourceRecordId"),
    workflowType: requiredString(body.workflowType, "workflowType") as RecommendationType,
    suggestedAction: requiredString(body.suggestedAction, "suggestedAction"),
    confidence: numberField(body.confidence) ?? 0.5,
    rationale: requiredString(body.rationale, "rationale"),
    payload: asRecord(body.payload),
    createdBy,
  }));
}

async function approveRecommendation(ctx: PluginContext, input: {
  companyId: string;
  recommendationId: string;
  body: Record<string, unknown>;
  userId: string;
}) {
  const existing = await getRecommendation(ctx, input.companyId, input.recommendationId);
  if (!existing) {
    throw new Error(`Recommendation not found: ${input.recommendationId}`);
  }
  if (!["ready_for_review", "failed", "blocked"].includes(existing.status)) {
    throw new Error(`Recommendation ${existing.id} cannot be approved from status ${existing.status}`);
  }

  const requestedVersion = numberField(input.body.recommendationVersion) ?? existing.version;
  if (requestedVersion !== existing.version) {
    throw new Error(`Stale recommendation version ${requestedVersion}; expected ${existing.version}`);
  }

  const clientId = stringField(input.body.clientId) ?? existing.clientId;
  const idempotencyKey = stringField(input.body.idempotencyKey)
    ?? `${existing.id}:${existing.version}:approve:${input.userId}`;

  const result = await approveRecommendationByWorkflow(ctx, {
    existing,
    input,
    clientId,
    idempotencyKey,
  });

  const updatedStatus = result.status === "applied" || result.status === "already_applied"
    ? "applied"
    : result.status === "blocked"
      ? "blocked"
      : "failed";
  const updated: AccountingRecommendation = {
    ...existing,
    status: updatedStatus,
    approvedBy: { type: "staff", userId: input.userId },
    payload: {
      ...asRecord(existing.payload),
      approvalResult: result,
    },
    updatedAt: new Date().toISOString(),
  };
  const recommendation = await storeRecommendation(ctx, updated);
  await ctx.activity.log({
    companyId: input.companyId,
    message: `Approval result for accounting recommendation ${existing.id}: ${result.status}`,
    entityType: RECOMMENDATION_ENTITY_TYPE,
    entityId: existing.id,
    metadata: {
      workflowType: existing.workflowType,
      staffUserId: input.userId,
      idempotencyKey,
      resultStatus: result.status,
      deletedLineIds: "deletedLineIds" in result ? result.deletedLineIds : [],
      blockedReasons: result.blockedReasons,
    },
  });
  return { recommendation, result };
}

async function approveRecommendationByWorkflow(ctx: PluginContext, input: {
  existing: AccountingRecommendation;
  input: {
    companyId: string;
    body: Record<string, unknown>;
    userId: string;
  };
  clientId: string;
  idempotencyKey: string;
}): Promise<GuardedDuplicateDeletionResult | GuardedAccountingApprovalResult> {
  const { existing } = input;
  const odooDatabase = requiredString(input.input.body.odooDatabase, "odooDatabase");
  if (existing.workflowType === "duplicate_bank_statement_line") {
    const payload = duplicatePayload(existing.payload);
    const lineIdToKeep = stringField(input.input.body.lineIdToKeep) ?? payload.recommendedLineIdToKeep;
    const lineIdsToDelete = stringArrayField(input.input.body.lineIdsToDelete) ?? payload.recommendedLineIdsToDelete;
    return approveDuplicateBankStatementLineDeletion({
      request: {
        companyId: input.input.companyId,
        clientId: input.clientId,
        odooDatabase,
        recommendationId: existing.id,
        recommendationVersion: existing.version,
        staffUserId: input.input.userId,
        idempotencyKey: input.idempotencyKey,
        lineIdToKeep,
        lineIdsToDelete,
        periodLockDate: stringField(input.input.body.periodLockDate),
      },
      odoo: new ProxyOdooAccountingClient(ctx),
      audit: activityAuditSink(ctx),
      idempotencyStore: stateIdempotencyStore(ctx, input.input.companyId),
    });
  }

  if (existing.workflowType === "ap_coding") {
    return approveApCoding({
      request: {
        companyId: input.input.companyId,
        clientId: input.clientId,
        odooDatabase,
        recommendationId: existing.id,
        recommendationVersion: existing.version,
        staffUserId: input.input.userId,
        idempotencyKey: input.idempotencyKey,
        payload: apCodingPayload(asRecord(input.input.body.payload).billId ? input.input.body.payload : existing.payload),
      },
      odoo: new ProxyOdooAccountingClient(ctx),
      audit: activityAuditSink(ctx),
      idempotencyStore: stateIdempotencyStore(ctx, input.input.companyId),
    });
  }

  if (existing.workflowType === "bank_reconciliation") {
    return approveBankReconciliation({
      request: {
        companyId: input.input.companyId,
        clientId: input.clientId,
        odooDatabase,
        recommendationId: existing.id,
        recommendationVersion: existing.version,
        staffUserId: input.input.userId,
        idempotencyKey: input.idempotencyKey,
        payload: bankReconciliationPayload(
          asRecord(input.input.body.payload).statementLineId ? input.input.body.payload : existing.payload,
        ),
        periodLockDate: stringField(input.input.body.periodLockDate),
      },
      odoo: new ProxyOdooAccountingClient(ctx),
      audit: activityAuditSink(ctx),
      idempotencyStore: stateIdempotencyStore(ctx, input.input.companyId),
    });
  }

  throw new Error(`Unsupported approval workflow for MVP: ${existing.workflowType}`);
}

async function storeRecommendation(ctx: PluginContext, recommendation: AccountingRecommendation) {
  const entity = await ctx.entities.upsert({
    entityType: RECOMMENDATION_ENTITY_TYPE,
    scopeKind: "company",
    scopeId: recommendation.companyId,
    externalId: recommendation.id,
    title: recommendation.suggestedAction,
    status: recommendation.status,
    data: recommendation as unknown as Record<string, unknown>,
  });
  return entity.data as unknown as AccountingRecommendation;
}

async function getRecommendation(ctx: PluginContext, companyId: string, recommendationId: string) {
  const rows = await ctx.entities.list({
    entityType: RECOMMENDATION_ENTITY_TYPE,
    scopeKind: "company",
    scopeId: companyId,
    externalId: recommendationId,
    limit: 1,
  });
  return rows[0]?.data as unknown as AccountingRecommendation | undefined;
}

async function listRecommendations(ctx: PluginContext, companyId: string) {
  const rows = await ctx.entities.list({
    entityType: RECOMMENDATION_ENTITY_TYPE,
    scopeKind: "company",
    scopeId: companyId,
    limit: 500,
  });
  return rows.map((row) => row.data as unknown as AccountingRecommendation);
}

async function createWorkpaper(ctx: PluginContext, input: {
  companyId: string;
  body: Record<string, unknown>;
  userId: string;
}) {
  const clientId = requiredString(input.body.clientId, "clientId");
  const title = stringField(input.body.title) ?? "Accounting Working Paper";
  const period = requiredString(input.body.period, "period");
  const workpaper = asRecord(input.body.workpaper).tabs
    ? input.body.workpaper as WorkpaperSpec
    : createCloseWorkpaperSpec({
      title,
      clientId,
      period,
      createdBy: { type: "staff", userId: input.userId },
    });
  const proxyResult = await callGoogleWorkpaperProxy(ctx, "create_google_sheet", {
    companyId: input.companyId,
    clientId,
    period,
    title,
    driveFolderId: stringField(input.body.driveFolderId),
    workpaper,
  });
  const proxyBody = asRecord(proxyResult);
  const now = new Date().toISOString();
  const record: WorkpaperRecord = {
    id: randomUUID(),
    companyId: input.companyId,
    clientId,
    title,
    period,
    googleSheetId: stringField(proxyBody.googleSheetId) ?? stringField(proxyBody.sheetId),
    googleSheetUrl: stringField(proxyBody.googleSheetUrl) ?? stringField(proxyBody.url),
    xlsxExportUrl: null,
    status: "created",
    workpaper,
    createdBy: { type: "staff", userId: input.userId },
    createdAt: now,
    updatedAt: now,
    metadata: { proxyResult },
  };
  await storeWorkpaper(ctx, record);
  await ctx.activity.log({
    companyId: input.companyId,
    message: `Created accounting workpaper ${record.id}`,
    entityType: WORKPAPER_ENTITY_TYPE,
    entityId: record.id,
    metadata: {
      clientId,
      period,
      googleSheetId: record.googleSheetId,
      googleSheetUrl: record.googleSheetUrl,
    },
  });
  return record;
}

async function exportWorkpaperXlsx(ctx: PluginContext, input: {
  companyId: string;
  workpaperId: string;
  userId: string;
}) {
  const record = await getWorkpaper(ctx, input.companyId, input.workpaperId);
  if (!record) {
    throw new Error(`Workpaper not found: ${input.workpaperId}`);
  }
  const proxyResult = await callGoogleWorkpaperProxy(ctx, "export_xlsx", {
    companyId: input.companyId,
    clientId: record.clientId,
    workpaperId: record.id,
    googleSheetId: record.googleSheetId,
  });
  const body = asRecord(proxyResult);
  const updated: WorkpaperRecord = {
    ...record,
    status: "exported",
    xlsxExportUrl: stringField(body.xlsxExportUrl) ?? stringField(body.downloadUrl),
    updatedAt: new Date().toISOString(),
    metadata: {
      ...(record.metadata ?? {}),
      lastExport: proxyResult,
      exportedByUserId: input.userId,
    },
  };
  await storeWorkpaper(ctx, updated);
  await ctx.activity.log({
    companyId: input.companyId,
    message: `Exported accounting workpaper ${record.id} as XLSX`,
    entityType: WORKPAPER_ENTITY_TYPE,
    entityId: record.id,
    metadata: {
      clientId: record.clientId,
      googleSheetId: record.googleSheetId,
      xlsxExportUrl: updated.xlsxExportUrl,
      exportedByUserId: input.userId,
    },
  });
  return { workpaper: updated, export: proxyResult };
}

async function storeWorkpaper(ctx: PluginContext, record: WorkpaperRecord) {
  const entity = await ctx.entities.upsert({
    entityType: WORKPAPER_ENTITY_TYPE,
    scopeKind: "company",
    scopeId: record.companyId,
    externalId: record.id,
    title: record.title,
    status: record.status,
    data: record as unknown as Record<string, unknown>,
  });
  return entity.data as unknown as WorkpaperRecord;
}

async function getWorkpaper(ctx: PluginContext, companyId: string, workpaperId: string) {
  const rows = await ctx.entities.list({
    entityType: WORKPAPER_ENTITY_TYPE,
    scopeKind: "company",
    scopeId: companyId,
    externalId: workpaperId,
    limit: 1,
  });
  return rows[0]?.data as unknown as WorkpaperRecord | undefined;
}

async function listWorkpapers(ctx: PluginContext, companyId: string) {
  const rows = await ctx.entities.list({
    entityType: WORKPAPER_ENTITY_TYPE,
    scopeKind: "company",
    scopeId: companyId,
    limit: 500,
  });
  return rows.map((row) => row.data as unknown as WorkpaperRecord);
}

async function rejectRecommendation(ctx: PluginContext, input: {
  companyId: string;
  recommendationId: string;
  userId: string;
}) {
  const existing = await getRecommendation(ctx, input.companyId, input.recommendationId);
  if (!existing) {
    throw new Error(`Recommendation not found: ${input.recommendationId}`);
  }
  const rejected: AccountingRecommendation = {
    ...existing,
    status: "rejected",
    approvedBy: { type: "staff", userId: input.userId },
    updatedAt: new Date().toISOString(),
  };
  await ctx.activity.log({
    companyId: input.companyId,
    message: `Rejected accounting recommendation ${input.recommendationId}`,
    entityType: RECOMMENDATION_ENTITY_TYPE,
    entityId: input.recommendationId,
    metadata: { workflowType: rejected.workflowType, userId: input.userId },
  });
  return storeRecommendation(ctx, rejected);
}

class ProxyOdooAccountingClient implements OdooAccountingClient, OdooApCodingClient, OdooReconciliationClient {
  constructor(private readonly ctx: PluginContext) {}

  async getBankStatementLine(lineId: string, context: OdooMutationContext): Promise<BankStatementLine | null> {
    const data = await callOdooMutationProxy(this.ctx, "get_bank_statement_line", { lineId, context });
    const body = asRecord(data);
    const line = body.bankStatementLine ?? body.line ?? data;
    return line == null ? null : asRecord(line) as unknown as BankStatementLine;
  }

  async deleteBankStatementLine(lineId: string, context: OdooMutationContext): Promise<OdooDeleteResult> {
    const data = await callOdooMutationProxy(this.ctx, "delete_bank_statement_line", { lineId, context });
    const body = asRecord(data);
    return {
      lineId,
      deleted: body.deleted === undefined ? true : Boolean(body.deleted),
      odooUserId: stringField(body.odooUserId),
      message: stringField(body.message),
      raw: data,
    };
  }

  async getVendorBill(billId: string, context: OdooMutationContext): Promise<VendorBill | null> {
    const data = await callOdooMutationProxy(this.ctx, "get_vendor_bill", { billId, context });
    const body = asRecord(data);
    const bill = body.vendorBill ?? body.bill ?? data;
    return bill == null ? null : asRecord(bill) as unknown as VendorBill;
  }

  async applyApCoding(payload: ApCodingPayload, context: OdooMutationContext): Promise<OdooActionResult> {
    const data = await callOdooMutationProxy(this.ctx, "apply_ap_coding", { payload, context });
    return odooActionResult("apply_ap_coding", data);
  }

  async applyBankReconciliation(
    payload: BankReconciliationPayload,
    context: OdooMutationContext,
  ): Promise<OdooActionResult> {
    const data = await callOdooMutationProxy(this.ctx, "apply_bank_reconciliation", { payload, context });
    return odooActionResult("apply_bank_reconciliation", data);
  }
}

async function callOdooMutationProxy(ctx: PluginContext, action: string, body: Record<string, unknown>) {
  const config = await ctx.config.get();
  const proxyUrl = stringField(config.odooMutationProxyUrl);
  if (!proxyUrl) {
    throw new Error("odooMutationProxyUrl is not configured");
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  const secretRef = stringField(config.odooMutationProxySecretRef);
  if (secretRef) {
    headers.authorization = `Bearer ${await ctx.secrets.resolve(secretRef)}`;
  }

  const response = await ctx.http.fetch(proxyUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ action, ...body }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Odoo mutation proxy returned ${response.status}: ${text}`);
  }
  return parseJsonOrText(text);
}

async function callGoogleWorkpaperProxy(ctx: PluginContext, action: string, body: Record<string, unknown>) {
  const config = await ctx.config.get();
  const proxyUrl = stringField(config.googleWorkpaperProxyUrl);
  if (!proxyUrl) {
    throw new Error("googleWorkpaperProxyUrl is not configured");
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  const secretRef = stringField(config.googleWorkpaperProxySecretRef);
  if (secretRef) {
    headers.authorization = `Bearer ${await ctx.secrets.resolve(secretRef)}`;
  }

  const response = await ctx.http.fetch(proxyUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ action, ...body }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Google workpaper proxy returned ${response.status}: ${text}`);
  }
  return parseJsonOrText(text);
}

function activityAuditSink(ctx: PluginContext): AccountingAuditSink {
  return {
    async record(event) {
      await ctx.activity.log({
        companyId: event.companyId,
        message: event.action,
        entityType: event.entityType,
        entityId: event.entityId,
        metadata: {
          clientId: event.clientId,
          actorType: event.actorType,
          actorId: event.actorId,
          idempotencyKey: event.idempotencyKey,
          occurredAt: event.occurredAt,
          ...event.details,
        },
      });
    },
  };
}

function stateIdempotencyStore<TResult>(
  ctx: PluginContext,
  companyId: string,
): IdempotencyStore<TResult> {
  return {
    async get(key) {
      return await ctx.state.get({
        scopeKind: "company",
        scopeId: companyId,
        namespace: "accounting-approval-idempotency",
        stateKey: key,
      }) as TResult | null;
    },
    async set(key, result) {
      await ctx.state.set({
        scopeKind: "company",
        scopeId: companyId,
        namespace: "accounting-approval-idempotency",
        stateKey: key,
      }, result);
    },
  };
}

function duplicatePayload(value: unknown): DuplicateBankStatementLinePayload {
  const body = asRecord(value);
  const recommendedLineIdToKeep = requiredString(body.recommendedLineIdToKeep, "payload.recommendedLineIdToKeep");
  const recommendedLineIdsToDelete = stringArrayField(body.recommendedLineIdsToDelete);
  if (!recommendedLineIdsToDelete) {
    throw new Error("payload.recommendedLineIdsToDelete is required");
  }
  return {
    duplicateCandidateLineIds: stringArrayField(body.duplicateCandidateLineIds) ?? [],
    recommendedLineIdToKeep,
    recommendedLineIdsToDelete,
    riskLevel: requiredString(body.riskLevel, "payload.riskLevel") as DuplicateBankStatementLinePayload["riskLevel"],
    deletionEligibilityStatus: requiredString(
      body.deletionEligibilityStatus,
      "payload.deletionEligibilityStatus",
    ) as DuplicateBankStatementLinePayload["deletionEligibilityStatus"],
    matchingEvidence: asRecord(body.matchingEvidence) as unknown as DuplicateBankStatementLinePayload["matchingEvidence"],
  };
}

function apCodingPayload(value: unknown): ApCodingPayload {
  const body = asRecord(value);
  const rawUpdates = body.lineUpdates;
  if (!Array.isArray(rawUpdates)) {
    throw new Error("payload.lineUpdates is required");
  }
  return {
    billId: requiredString(body.billId, "payload.billId"),
    lineUpdates: rawUpdates.map((item, index) => {
      const update = asRecord(item);
      return {
        lineId: requiredString(update.lineId, `payload.lineUpdates[${index}].lineId`),
        accountId: requiredString(update.accountId, `payload.lineUpdates[${index}].accountId`),
        taxIds: stringArrayField(update.taxIds) ?? undefined,
        analyticDistribution: numberRecordField(update.analyticDistribution),
        label: stringField(update.label),
        memo: stringField(update.memo),
      };
    }),
    memo: stringField(body.memo),
  };
}

function bankReconciliationPayload(value: unknown): BankReconciliationPayload {
  const body = asRecord(value);
  return {
    statementLineId: requiredString(body.statementLineId, "payload.statementLineId"),
    action: requiredString(body.action, "payload.action") as BankReconciliationPayload["action"],
    targetMoveLineIds: stringArrayField(body.targetMoveLineIds) ?? undefined,
    paymentIds: stringArrayField(body.paymentIds) ?? undefined,
    writeOffAccountId: stringField(body.writeOffAccountId),
    amount: typeof body.amount === "number" || typeof body.amount === "string" ? body.amount : null,
    currency: stringField(body.currency),
    memo: stringField(body.memo),
  };
}

function odooActionResult(action: string, value: unknown): OdooActionResult {
  const body = asRecord(value);
  return {
    action,
    applied: body.applied === undefined ? true : Boolean(body.applied),
    odooUserId: stringField(body.odooUserId),
    message: stringField(body.message),
    raw: value,
  };
}

function parseStatementLines(value: unknown): BankStatementLine[] {
  if (!Array.isArray(value)) {
    throw new Error("statementLines must be an array");
  }
  return value.map((item) => asRecord(item) as unknown as BankStatementLine);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function requiredString(value: unknown, field: string): string {
  const out = stringField(value);
  if (!out) throw new Error(`${field} is required`);
  return out;
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function numberField(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function stringArrayField(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out = value
    .map((item) => stringField(item))
    .filter((item): item is string => Boolean(item));
  return out.length === value.length ? out : null;
}

function numberRecordField(value: unknown): Record<string, number> | undefined {
  const body = asRecord(value);
  const entries = Object.entries(body)
    .map(([key, raw]) => [key, numberField(raw)] as const)
    .filter((entry): entry is readonly [string, number] => entry[1] !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function parseJsonOrText(text: string): unknown {
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export default plugin;
runWorker(plugin, import.meta.url);
