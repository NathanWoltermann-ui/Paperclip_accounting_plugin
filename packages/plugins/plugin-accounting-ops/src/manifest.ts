import type { PaperclipPluginManifestV1, PluginToolDeclaration } from "@paperclipai/plugin-sdk";

export const ACCOUNTING_OPS_PLUGIN_ID = "accountify.accounting-ops";

const companyClientSchema = {
  type: "object",
  required: ["clientId"],
  properties: {
    clientId: { type: "string", description: "Accounting client identifier in the staff dashboard." },
    odooDatabase: { type: "string", description: "Odoo database name for this client." },
    dateFrom: { type: "string", description: "Inclusive ISO date filter." },
    dateTo: { type: "string", description: "Inclusive ISO date filter." },
  },
  additionalProperties: true,
};

export const ACCOUNTING_TOOL_DECLARATIONS: PluginToolDeclaration[] = [
  {
    name: "odoo.read_vendor_bills",
    displayName: "Read Odoo Vendor Bills",
    description: "Read-only Odoo access for draft vendor bills, bill lines, vendor metadata, attachments, OCR fields, taxes, and account context.",
    parametersSchema: {
      ...companyClientSchema,
      properties: {
        ...companyClientSchema.properties,
        vendorId: { type: "string" },
        state: { type: "string", enum: ["draft", "posted", "cancelled"] },
      },
    },
  },
  {
    name: "odoo.read_bill_lines",
    displayName: "Read Odoo Bill Lines",
    description: "Read-only Odoo access for line-level bill coding context used by AP coding suggestions.",
    parametersSchema: {
      ...companyClientSchema,
      required: ["clientId", "billId"],
      properties: {
        ...companyClientSchema.properties,
        billId: { type: "string" },
      },
    },
  },
  {
    name: "odoo.read_bank_statement_lines",
    displayName: "Read Odoo Bank Statement Lines",
    description: "Read-only Odoo access for bank or credit-card statement lines within a requested account/journal/date range.",
    parametersSchema: {
      ...companyClientSchema,
      properties: {
        ...companyClientSchema.properties,
        bankAccountId: { type: "string" },
        journalId: { type: "string" },
        includeReconciled: { type: "boolean", default: false },
        statementLines: {
          type: "array",
          description: "Optional sandbox payload used when no Odoo read proxy is configured.",
          items: { type: "object" },
        },
      },
    },
  },
  {
    name: "odoo.read_open_items",
    displayName: "Read Odoo Open Items",
    description: "Read-only Odoo access for open invoices, bills, payments, receivables, payables, and candidate reconciliation targets.",
    parametersSchema: companyClientSchema,
  },
  {
    name: "odoo.read_chart_of_accounts",
    displayName: "Read Odoo Chart Of Accounts",
    description: "Read-only Odoo access for accounts, taxes, journals, analytic dimensions, and coding constraints.",
    parametersSchema: companyClientSchema,
  },
  {
    name: "accounting.identify_duplicate_bank_statement_lines",
    displayName: "Identify Duplicate Bank Statement Lines",
    description: "Deterministically group suspected duplicate bank statement lines and return keep/delete recommendations with evidence. This tool never deletes from Odoo.",
    parametersSchema: {
      type: "object",
      required: ["clientId", "statementLines"],
      properties: {
        clientId: { type: "string" },
        statementLines: { type: "array", items: { type: "object" } },
        bankAccountId: { type: "string" },
        journalId: { type: "string" },
        dateFrom: { type: "string" },
        dateTo: { type: "string" },
        nearDateWindowDays: { type: "number", minimum: 0, maximum: 7 },
        minimumTextSimilarity: { type: "number", minimum: 0, maximum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "recommendation.create",
    displayName: "Create Accounting Recommendation",
    description: "Create a reviewable accounting recommendation. Recommendations require staff approval before any Odoo mutation.",
    parametersSchema: {
      type: "object",
      required: ["clientId", "workflowType", "sourceRecordType", "sourceRecordId", "suggestedAction", "rationale", "payload"],
      properties: {
        clientId: { type: "string" },
        sourceSystem: { type: "string" },
        sourceRecordType: { type: "string" },
        sourceRecordId: { type: "string" },
        workflowType: {
          type: "string",
          enum: ["ap_coding", "bank_reconciliation", "duplicate_bank_statement_line", "working_paper", "close_check"],
        },
        suggestedAction: { type: "string" },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        rationale: { type: "string" },
        payload: { type: "object" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "workpaper.create_google_sheet",
    displayName: "Create Google Sheets Working Paper",
    description: "Create a Google Sheets working paper in the firm's controlled Drive. The proxy owns Google credentials and folder policy.",
    parametersSchema: {
      type: "object",
      required: ["clientId", "period", "title", "workpaper"],
      properties: {
        clientId: { type: "string" },
        period: { type: "string" },
        title: { type: "string" },
        driveFolderId: { type: "string" },
        workpaper: { type: "object" },
      },
      additionalProperties: false,
    },
  },
];

const accountingSkillMarkdown = `# Accounting AI Control Policy

You assist accounting staff. You may read Odoo context, prepare recommendations, and create working papers.

Hard rules:

- Never approve your own recommendation.
- Never delete, post, reconcile, or code records directly in Odoo.
- Every AP coding, reconciliation, and duplicate deletion recommendation must include evidence, confidence, and a clear suggested action.
- Duplicate bank statement line deletion is high risk. Recommend deletion only for unreconciled, unlocked, safe-to-delete candidates and leave final approval to staff.
- Working papers must include source data, calculations, exceptions, reviewer notes, and audit trail tabs.
`;

const manifest: PaperclipPluginManifestV1 = {
  id: ACCOUNTING_OPS_PLUGIN_ID,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Accounting Ops",
  description: "Odoo-backed accounting agents for AP coding, reconciliation suggestions, duplicate bank line review, and Google Sheets working papers.",
  author: "Paperclip",
  categories: ["automation", "connector"],
  capabilities: [
    "agent.tools.register",
    "http.outbound",
    "secrets.read-ref",
    "plugin.state.read",
    "plugin.state.write",
    "activity.log.write",
    "api.routes.register",
    "issues.create",
    "issues.wakeup",
    "agents.managed",
    "projects.managed",
    "routines.managed",
    "skills.managed",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      odooReadProxyUrl: {
        type: "string",
        description: "HTTPS endpoint for read-only Odoo proxy calls owned by the staff dashboard backend.",
      },
      odooReadProxySecretRef: {
        type: "string",
        description: "Paperclip secret ref resolved as the bearer token for the read-only Odoo proxy.",
      },
      odooMutationProxyUrl: {
        type: "string",
        description: "HTTPS endpoint for staff-approved Odoo mutations. Never exposed as an agent tool.",
      },
      odooMutationProxySecretRef: {
        type: "string",
        description: "Paperclip secret ref resolved as the bearer token for staff-approved Odoo mutations.",
      },
      googleWorkpaperProxyUrl: {
        type: "string",
        description: "HTTPS endpoint for firm-owned Google Sheets workpaper creation/export orchestration.",
      },
      googleWorkpaperProxySecretRef: {
        type: "string",
        description: "Paperclip secret ref resolved as the bearer token for the Google workpaper proxy.",
      },
    },
    additionalProperties: false,
  },
  apiRoutes: [
    {
      routeKey: "agent-request",
      method: "POST",
      path: "/agent-requests",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "get-recommendation",
      method: "GET",
      path: "/recommendations/:recommendationId",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "list-recommendations",
      method: "GET",
      path: "/recommendations",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "approve-recommendation",
      method: "POST",
      path: "/recommendations/:recommendationId/approve",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "reject-recommendation",
      method: "POST",
      path: "/recommendations/:recommendationId/reject",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "create-workpaper",
      method: "POST",
      path: "/workpapers",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "export-workpaper-xlsx",
      method: "GET",
      path: "/workpapers/:workpaperId/export-xlsx",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
  ],
  tools: ACCOUNTING_TOOL_DECLARATIONS,
  projects: [
    {
      projectKey: "accounting-ai-ops",
      displayName: "Accounting AI Ops",
      description: "Managed project for Odoo-backed AP coding, reconciliation, duplicate bank line review, and working papers.",
      status: "in_progress",
      color: "blue",
    },
  ],
  agents: [
    {
      agentKey: "ap-coding-agent",
      displayName: "AP Coding Agent",
      role: "cfo",
      title: "AP Coding Assistant",
      icon: "database",
      status: "paused",
      adapterPreference: ["codex_local", "claude_local", "process"],
      capabilities: "Prepares vendor bill account, tax, analytic tag, and memo suggestions from Odoo draft bill context.",
      instructions: {
        entryFile: "ACCOUNTING_AI_POLICY.md",
        content: accountingSkillMarkdown,
      },
    },
    {
      agentKey: "reconciliation-agent",
      displayName: "Reconciliation Agent",
      role: "cfo",
      title: "Bank Reconciliation Assistant",
      icon: "search",
      status: "paused",
      adapterPreference: ["codex_local", "claude_local", "process"],
      capabilities: "Prepares bank and credit-card reconciliation suggestions and never applies them without staff approval.",
      instructions: {
        entryFile: "ACCOUNTING_AI_POLICY.md",
        content: accountingSkillMarkdown,
      },
    },
    {
      agentKey: "duplicate-bank-line-agent",
      displayName: "Duplicate Bank Line Agent",
      role: "cfo",
      title: "Duplicate Bank Statement Line Assistant",
      icon: "shield",
      status: "paused",
      adapterPreference: ["codex_local", "claude_local", "process"],
      capabilities: "Identifies duplicate bank statement lines and prepares deletion recommendations for staff approval.",
      instructions: {
        entryFile: "ACCOUNTING_AI_POLICY.md",
        content: accountingSkillMarkdown,
      },
    },
    {
      agentKey: "working-paper-agent",
      displayName: "Working Paper Agent",
      role: "cfo",
      title: "Working Paper Assistant",
      icon: "file-code",
      status: "paused",
      adapterPreference: ["codex_local", "claude_local", "process"],
      capabilities: "Creates Google Sheets working papers with source data, formulas, exceptions, reviewer notes, and audit trail tabs.",
      instructions: {
        entryFile: "ACCOUNTING_AI_POLICY.md",
        content: accountingSkillMarkdown,
      },
    },
    {
      agentKey: "month-end-check-agent",
      displayName: "Month-End Check Agent",
      role: "cfo",
      title: "Month-End Close Check Assistant",
      icon: "shield",
      status: "paused",
      adapterPreference: ["codex_local", "claude_local", "process"],
      capabilities: "Runs close checks for unreconciled bank lines, uncoded bills, stale balances, missing attachments, cutoff issues, and exceptions.",
      instructions: {
        entryFile: "ACCOUNTING_AI_POLICY.md",
        content: accountingSkillMarkdown,
      },
    },
  ],
  routines: [
    {
      routineKey: "ap-coding-review",
      title: "Prepare AP coding recommendations",
      description: "Pull draft Odoo vendor bills and prepare coding suggestions for staff review.",
      assigneeRef: { resourceKind: "agent", resourceKey: "ap-coding-agent" },
      projectRef: { resourceKind: "project", resourceKey: "accounting-ai-ops" },
      status: "paused",
      priority: "medium",
    },
    {
      routineKey: "bank-reconciliation-review",
      title: "Prepare bank reconciliation recommendations",
      description: "Pull unreconciled Odoo bank statement lines and open items, then prepare reconciliation suggestions.",
      assigneeRef: { resourceKind: "agent", resourceKey: "reconciliation-agent" },
      projectRef: { resourceKind: "project", resourceKey: "accounting-ai-ops" },
      status: "paused",
      priority: "medium",
    },
    {
      routineKey: "duplicate-bank-line-review",
      title: "Identify duplicate bank statement lines",
      description: "Find duplicate statement lines in a requested account/journal/date range and prepare staff-approved deletion recommendations.",
      assigneeRef: { resourceKind: "agent", resourceKey: "duplicate-bank-line-agent" },
      projectRef: { resourceKind: "project", resourceKey: "accounting-ai-ops" },
      status: "paused",
      priority: "high",
    },
    {
      routineKey: "working-paper-refresh",
      title: "Refresh accounting working papers",
      description: "Create or refresh Google Sheets workpapers with source data, calculations, exceptions, reviewer notes, and audit trail tabs.",
      assigneeRef: { resourceKind: "agent", resourceKey: "working-paper-agent" },
      projectRef: { resourceKind: "project", resourceKey: "accounting-ai-ops" },
      status: "paused",
      priority: "medium",
    },
    {
      routineKey: "month-end-close-checks",
      title: "Run month-end close checks",
      description: "Review Odoo accounting data for unreconciled bank lines, uncoded bills, missing attachments, cutoff issues, stale balances, and close exceptions.",
      assigneeRef: { resourceKind: "agent", resourceKey: "month-end-check-agent" },
      projectRef: { resourceKind: "project", resourceKey: "accounting-ai-ops" },
      status: "paused",
      priority: "high",
    },
  ],
  skills: [
    {
      skillKey: "accounting-ai-control-policy",
      displayName: "Accounting AI Control Policy",
      slug: "accounting-ai-control-policy",
      description: "Human-in-the-loop accounting control policy for Odoo and Google Sheets workflows.",
      markdown: accountingSkillMarkdown,
    },
  ],
};

export default manifest;
