import { evaluateBankStatementLineReconciliationEligibility } from "./reconciliation.js";
import type {
  AccountingAuditSink,
  GuardedAccountingApprovalResult,
  GuardedApCodingApprovalRequest,
  GuardedBankReconciliationApprovalRequest,
  IdempotencyStore,
  OdooApCodingClient,
  OdooMutationContext,
  OdooReconciliationClient,
} from "./types.js";

export async function approveApCoding(input: {
  request: GuardedApCodingApprovalRequest;
  odoo: OdooApCodingClient;
  audit: AccountingAuditSink;
  idempotencyStore?: IdempotencyStore<GuardedAccountingApprovalResult>;
}): Promise<GuardedAccountingApprovalResult> {
  const { request, odoo, audit, idempotencyStore } = input;
  const prior = await idempotencyStore?.get(request.idempotencyKey);
  if (prior) return { ...prior, status: prior.status === "applied" ? "already_applied" : prior.status };

  const context = mutationContext(request);
  await audit.record({
    companyId: request.companyId,
    clientId: request.clientId,
    actorType: "staff",
    actorId: request.staffUserId,
    action: "ap_coding.apply_requested",
    entityType: "accounting_recommendation",
    entityId: request.recommendationId,
    idempotencyKey: request.idempotencyKey,
    occurredAt: new Date().toISOString(),
    details: { billId: request.payload.billId, lineUpdates: request.payload.lineUpdates },
  });

  const bill = await odoo.getVendorBill(request.payload.billId, context);
  const blockedReasons: string[] = [];
  if (!bill) blockedReasons.push("vendor_bill_not_found");
  if (bill?.state !== "draft") blockedReasons.push(`vendor_bill_state_${bill?.state ?? "unknown"}_is_not_draft`);
  if (bill?.locked) blockedReasons.push("vendor_bill_is_locked");
  if (request.payload.lineUpdates.length === 0) blockedReasons.push("no_line_updates");
  for (const update of request.payload.lineUpdates) {
    if (!update.lineId) blockedReasons.push("line_update_missing_line_id");
    if (!update.accountId) blockedReasons.push(`line_${update.lineId || "unknown"}_missing_account_id`);
    if (bill?.lineIds && !bill.lineIds.includes(update.lineId)) {
      blockedReasons.push(`line_${update.lineId}_not_on_vendor_bill`);
    }
  }

  if (blockedReasons.length > 0) {
    return persistBlocked({ request, audit, idempotencyStore, action: "ap_coding.apply", blockedReasons });
  }

  try {
    const odooResult = await odoo.applyApCoding(request.payload, context);
    const result: GuardedAccountingApprovalResult = {
      recommendationId: request.recommendationId,
      status: "applied",
      action: "ap_coding.apply",
      odooResult,
      blockedReasons: [],
      appliedAt: new Date().toISOString(),
    };
    await audit.record({
      companyId: request.companyId,
      clientId: request.clientId,
      actorType: "staff",
      actorId: request.staffUserId,
      action: "ap_coding.apply_applied",
      entityType: "accounting_recommendation",
      entityId: request.recommendationId,
      idempotencyKey: request.idempotencyKey,
      occurredAt: result.appliedAt ?? new Date().toISOString(),
      details: { billId: request.payload.billId, odooResult },
    });
    await idempotencyStore?.set(request.idempotencyKey, result);
    return result;
  } catch (error) {
    return persistFailed({ request, audit, idempotencyStore, action: "ap_coding.apply", error });
  }
}

export async function approveBankReconciliation(input: {
  request: GuardedBankReconciliationApprovalRequest;
  odoo: OdooReconciliationClient;
  audit: AccountingAuditSink;
  idempotencyStore?: IdempotencyStore<GuardedAccountingApprovalResult>;
}): Promise<GuardedAccountingApprovalResult> {
  const { request, odoo, audit, idempotencyStore } = input;
  const prior = await idempotencyStore?.get(request.idempotencyKey);
  if (prior) return { ...prior, status: prior.status === "applied" ? "already_applied" : prior.status };

  const context = mutationContext(request);
  await audit.record({
    companyId: request.companyId,
    clientId: request.clientId,
    actorType: "staff",
    actorId: request.staffUserId,
    action: "bank_reconciliation.apply_requested",
    entityType: "accounting_recommendation",
    entityId: request.recommendationId,
    idempotencyKey: request.idempotencyKey,
    occurredAt: new Date().toISOString(),
    details: request.payload as unknown as Record<string, unknown>,
  });

  const line = await odoo.getBankStatementLine(request.payload.statementLineId, context);
  const eligibility = evaluateBankStatementLineReconciliationEligibility(line, {
    periodLockDate: request.periodLockDate,
  });
  const blockedReasons = [...eligibility.reasons];
  if (request.payload.action === "needs_human_review") blockedReasons.push("recommendation_action_needs_human_review");
  if (request.payload.action === "match_existing" && (request.payload.targetMoveLineIds ?? []).length === 0) {
    blockedReasons.push("match_existing_requires_target_move_line_ids");
  }
  if (request.payload.action === "write_off" && !request.payload.writeOffAccountId) {
    blockedReasons.push("write_off_requires_account_id");
  }

  if (blockedReasons.length > 0) {
    return persistBlocked({ request, audit, idempotencyStore, action: "bank_reconciliation.apply", blockedReasons });
  }

  try {
    const odooResult = await odoo.applyBankReconciliation(request.payload, context);
    const result: GuardedAccountingApprovalResult = {
      recommendationId: request.recommendationId,
      status: "applied",
      action: "bank_reconciliation.apply",
      odooResult,
      blockedReasons: [],
      appliedAt: new Date().toISOString(),
    };
    await audit.record({
      companyId: request.companyId,
      clientId: request.clientId,
      actorType: "staff",
      actorId: request.staffUserId,
      action: "bank_reconciliation.apply_applied",
      entityType: "accounting_recommendation",
      entityId: request.recommendationId,
      idempotencyKey: request.idempotencyKey,
      occurredAt: result.appliedAt ?? new Date().toISOString(),
      details: { statementLineId: request.payload.statementLineId, odooResult },
    });
    await idempotencyStore?.set(request.idempotencyKey, result);
    return result;
  } catch (error) {
    return persistFailed({ request, audit, idempotencyStore, action: "bank_reconciliation.apply", error });
  }
}

function mutationContext(request: {
  companyId: string;
  clientId: string;
  odooDatabase: string;
  staffUserId: string;
  idempotencyKey: string;
}): OdooMutationContext {
  return {
    companyId: request.companyId,
    clientId: request.clientId,
    odooDatabase: request.odooDatabase,
    staffUserId: request.staffUserId,
    idempotencyKey: request.idempotencyKey,
  };
}

async function persistBlocked(input: {
  request: GuardedApCodingApprovalRequest | GuardedBankReconciliationApprovalRequest;
  audit: AccountingAuditSink;
  idempotencyStore?: IdempotencyStore<GuardedAccountingApprovalResult>;
  action: string;
  blockedReasons: string[];
}): Promise<GuardedAccountingApprovalResult> {
  const result: GuardedAccountingApprovalResult = {
    recommendationId: input.request.recommendationId,
    status: "blocked",
    action: input.action,
    odooResult: null,
    blockedReasons: [...new Set(input.blockedReasons)],
    appliedAt: null,
  };
  await input.audit.record({
    companyId: input.request.companyId,
    clientId: input.request.clientId,
    actorType: "system",
    actorId: "accounting-ops",
    action: `${input.action}_blocked`,
    entityType: "accounting_recommendation",
    entityId: input.request.recommendationId,
    idempotencyKey: input.request.idempotencyKey,
    occurredAt: new Date().toISOString(),
    details: { blockedReasons: result.blockedReasons },
  });
  await input.idempotencyStore?.set(input.request.idempotencyKey, result);
  return result;
}

async function persistFailed(input: {
  request: GuardedApCodingApprovalRequest | GuardedBankReconciliationApprovalRequest;
  audit: AccountingAuditSink;
  idempotencyStore?: IdempotencyStore<GuardedAccountingApprovalResult>;
  action: string;
  error: unknown;
}): Promise<GuardedAccountingApprovalResult> {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  const result: GuardedAccountingApprovalResult = {
    recommendationId: input.request.recommendationId,
    status: "failed",
    action: input.action,
    odooResult: null,
    blockedReasons: [message],
    appliedAt: null,
  };
  await input.audit.record({
    companyId: input.request.companyId,
    clientId: input.request.clientId,
    actorType: "system",
    actorId: "accounting-ops",
    action: `${input.action}_failed`,
    entityType: "accounting_recommendation",
    entityId: input.request.recommendationId,
    idempotencyKey: input.request.idempotencyKey,
    occurredAt: new Date().toISOString(),
    details: { error: message },
  });
  await input.idempotencyStore?.set(input.request.idempotencyKey, result);
  return result;
}
