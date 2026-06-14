import {
  evaluateBankStatementLineDeletionEligibility,
} from "./duplicate-bank-lines.js";
import type {
  AccountingAuditSink,
  GuardedDuplicateDeletionRequest,
  GuardedDuplicateDeletionResult,
  IdempotencyStore,
  OdooDeleteResult,
  OdooAccountingClient,
  OdooMutationContext,
} from "./types.js";

export async function approveDuplicateBankStatementLineDeletion(input: {
  request: GuardedDuplicateDeletionRequest;
  odoo: OdooAccountingClient;
  audit: AccountingAuditSink;
  idempotencyStore?: IdempotencyStore<GuardedDuplicateDeletionResult>;
}): Promise<GuardedDuplicateDeletionResult> {
  const { request, odoo, audit, idempotencyStore } = input;
  const prior = await idempotencyStore?.get(request.idempotencyKey);
  if (prior) {
    return { ...prior, status: prior.status === "applied" ? "already_applied" : prior.status };
  }

  const context: OdooMutationContext = {
    companyId: request.companyId,
    clientId: request.clientId,
    odooDatabase: request.odooDatabase,
    staffUserId: request.staffUserId,
    idempotencyKey: request.idempotencyKey,
  };

  await audit.record({
    companyId: request.companyId,
    clientId: request.clientId,
    actorType: "staff",
    actorId: request.staffUserId,
    action: "duplicate_bank_statement_line.delete_requested",
    entityType: "accounting_recommendation",
    entityId: request.recommendationId,
    idempotencyKey: request.idempotencyKey,
    occurredAt: new Date().toISOString(),
    details: {
      recommendationVersion: request.recommendationVersion,
      lineIdToKeep: request.lineIdToKeep,
      lineIdsToDelete: request.lineIdsToDelete,
    },
  });

  const blockedReasons: string[] = [];
  if (request.lineIdsToDelete.includes(request.lineIdToKeep)) {
    blockedReasons.push("line_to_keep_cannot_also_be_deleted");
  }
  if (new Set(request.lineIdsToDelete).size !== request.lineIdsToDelete.length) {
    blockedReasons.push("duplicate_delete_line_ids_in_request");
  }
  if (request.lineIdsToDelete.length === 0) {
    blockedReasons.push("no_line_ids_to_delete");
  }

  const liveLines = await Promise.all(
    request.lineIdsToDelete.map((lineId) => odoo.getBankStatementLine(lineId, context)),
  );
  const eligibility = liveLines.map((line, index) => evaluateBankStatementLineDeletionEligibility(line, {
    periodLockDate: request.periodLockDate,
  }));
  for (const check of eligibility) {
    if (check.status !== "eligible") {
      blockedReasons.push(...check.reasons.map((reason) => `${check.lineId}:${reason}`));
    }
  }

  if (blockedReasons.length > 0) {
    const result: GuardedDuplicateDeletionResult = {
      recommendationId: request.recommendationId,
      status: "blocked",
      keptLineId: request.lineIdToKeep,
      deletedLineIds: [],
      deletionResults: [],
      eligibility,
      blockedReasons: [...new Set(blockedReasons)],
      appliedAt: null,
    };
    await audit.record({
      companyId: request.companyId,
      clientId: request.clientId,
      actorType: "system",
      actorId: "accounting-ops",
      action: "duplicate_bank_statement_line.delete_blocked",
      entityType: "accounting_recommendation",
      entityId: request.recommendationId,
      idempotencyKey: request.idempotencyKey,
      occurredAt: new Date().toISOString(),
      details: { blockedReasons: result.blockedReasons, eligibility },
    });
    await idempotencyStore?.set(request.idempotencyKey, result);
    return result;
  }

  const deletionResults: OdooDeleteResult[] = [];
  try {
    for (const lineId of request.lineIdsToDelete) {
      deletionResults.push(await odoo.deleteBankStatementLine(lineId, context));
    }
  } catch (error) {
    const result: GuardedDuplicateDeletionResult = {
      recommendationId: request.recommendationId,
      status: "failed",
      keptLineId: request.lineIdToKeep,
      deletedLineIds: deletionResults.filter((item) => item.deleted).map((item) => item.lineId),
      deletionResults,
      eligibility,
      blockedReasons: [error instanceof Error ? error.message : String(error)],
      appliedAt: null,
    };
    await audit.record({
      companyId: request.companyId,
      clientId: request.clientId,
      actorType: "system",
      actorId: "accounting-ops",
      action: "duplicate_bank_statement_line.delete_failed",
      entityType: "accounting_recommendation",
      entityId: request.recommendationId,
      idempotencyKey: request.idempotencyKey,
      occurredAt: new Date().toISOString(),
      details: { deletionResults, error: result.blockedReasons[0] },
    });
    await idempotencyStore?.set(request.idempotencyKey, result);
    return result;
  }

  const appliedAt = new Date().toISOString();
  const result: GuardedDuplicateDeletionResult = {
    recommendationId: request.recommendationId,
    status: "applied",
    keptLineId: request.lineIdToKeep,
    deletedLineIds: deletionResults.filter((item) => item.deleted).map((item) => item.lineId),
    deletionResults,
    eligibility,
    blockedReasons: [],
    appliedAt,
  };
  await audit.record({
    companyId: request.companyId,
    clientId: request.clientId,
    actorType: "staff",
    actorId: request.staffUserId,
    action: "duplicate_bank_statement_line.delete_applied",
    entityType: "accounting_recommendation",
    entityId: request.recommendationId,
    idempotencyKey: request.idempotencyKey,
    occurredAt: appliedAt,
    details: {
      keptLineId: request.lineIdToKeep,
      deletedLineIds: result.deletedLineIds,
      deletionResults,
    },
  });
  await idempotencyStore?.set(request.idempotencyKey, result);
  return result;
}

export class MemoryIdempotencyStore<TResult> implements IdempotencyStore<TResult> {
  private readonly values = new Map<string, TResult>();

  async get(key: string): Promise<TResult | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, result: TResult): Promise<void> {
    this.values.set(key, result);
  }
}
