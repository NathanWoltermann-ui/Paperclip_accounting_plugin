import { createHash, randomUUID } from "node:crypto";
import type {
  AccountingActor,
  AccountingRecommendation,
  BankStatementLine,
  DuplicateBankStatementLineCandidate,
  DuplicateBankStatementLinePayload,
  RecommendationType,
} from "./types.js";

export function createAccountingRecommendation<TPayload>(input: {
  companyId: string;
  clientId: string;
  sourceSystem?: string;
  sourceRecordType: string;
  sourceRecordId: string;
  workflowType: RecommendationType;
  suggestedAction: string;
  confidence: number;
  rationale: string;
  payload: TPayload;
  createdBy: AccountingActor;
}): AccountingRecommendation<TPayload> {
  const now = new Date().toISOString();
  const stableSource = [
    input.companyId,
    input.clientId,
    input.workflowType,
    input.sourceSystem ?? "paperclip",
    input.sourceRecordType,
    input.sourceRecordId,
    JSON.stringify(input.payload),
  ].join("|");

  return {
    id: randomUUID(),
    companyId: input.companyId,
    clientId: input.clientId,
    sourceSystem: input.sourceSystem ?? "paperclip",
    sourceRecordType: input.sourceRecordType,
    sourceRecordId: input.sourceRecordId,
    workflowType: input.workflowType,
    status: "ready_for_review",
    suggestedAction: input.suggestedAction,
    confidence: clampConfidence(input.confidence),
    rationale: input.rationale,
    evidenceRefs: [],
    payload: input.payload,
    version: 1,
    idempotencyKey: createHash("sha256").update(stableSource).digest("hex"),
    createdBy: input.createdBy,
    approvedBy: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function duplicateCandidateToRecommendation(input: {
  companyId: string;
  clientId: string;
  candidate: DuplicateBankStatementLineCandidate;
  lines: BankStatementLine[];
  createdBy: AccountingActor;
}): AccountingRecommendation<DuplicateBankStatementLinePayload> {
  const payload: DuplicateBankStatementLinePayload = {
    duplicateCandidateLineIds: input.candidate.candidateLineIds,
    recommendedLineIdToKeep: input.candidate.recommendedLineIdToKeep,
    recommendedLineIdsToDelete: input.candidate.recommendedLineIdsToDelete,
    riskLevel: input.candidate.riskLevel,
    deletionEligibilityStatus: input.candidate.deletionEligibilityStatus,
    matchingEvidence: input.candidate.evidence,
  };
  const confidence = input.candidate.riskLevel === "exact" ? 0.98 : input.candidate.riskLevel === "probable" ? 0.86 : 0.62;
  return {
    ...createAccountingRecommendation({
      companyId: input.companyId,
      clientId: input.clientId,
      sourceSystem: "odoo",
      sourceRecordType: "account.bank.statement.line",
      sourceRecordId: input.candidate.groupId,
      workflowType: "duplicate_bank_statement_line",
      suggestedAction: `Keep ${input.candidate.recommendedLineIdToKeep} and delete ${input.candidate.recommendedLineIdsToDelete.join(", ")}`,
      confidence,
      rationale: `Detected ${input.candidate.riskLevel} duplicate bank statement lines using ${input.candidate.evidence.matchedFields.join(", ")}.`,
      payload,
      createdBy: input.createdBy,
    }),
    evidenceRefs: input.lines
      .filter((line) => input.candidate.candidateLineIds.includes(line.id))
      .map((line) => ({
        kind: "odoo_record" as const,
        label: `Bank statement line ${line.id}`,
        recordType: "account.bank.statement.line",
        recordId: line.id,
        data: {
          date: line.date,
          amount: line.amount,
          currency: line.currency,
          label: line.label,
          reference: line.reference,
          externalTransactionId: line.externalTransactionId,
        },
      })),
  };
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}
