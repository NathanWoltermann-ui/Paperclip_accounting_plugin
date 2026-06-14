export type RecommendationType =
  | "ap_coding"
  | "bank_reconciliation"
  | "duplicate_bank_statement_line"
  | "working_paper"
  | "close_check";

export type RecommendationStatus =
  | "draft"
  | "ready_for_review"
  | "approved"
  | "rejected"
  | "applied"
  | "failed"
  | "blocked";

export type DuplicateRiskLevel = "exact" | "probable" | "needs_review";

export type DeletionEligibilityStatus = "eligible" | "ineligible" | "needs_revalidation";

export type AccountingActor =
  | { type: "agent"; agentId: string; runId?: string | null }
  | { type: "staff"; userId: string }
  | { type: "system"; reason: string };

export interface AccountingEvidenceRef {
  kind:
    | "odoo_record"
    | "odoo_attachment"
    | "google_sheet"
    | "calculation"
    | "agent_reasoning"
    | "source_snapshot";
  label: string;
  recordType?: string | null;
  recordId?: string | null;
  url?: string | null;
  data?: Record<string, unknown> | null;
}

export interface AccountingRecommendation<TPayload = unknown> {
  id: string;
  companyId: string;
  clientId: string;
  sourceSystem: "odoo" | "google_sheets" | "paperclip" | string;
  sourceRecordType: string;
  sourceRecordId: string;
  workflowType: RecommendationType;
  status: RecommendationStatus;
  suggestedAction: string;
  confidence: number;
  rationale: string;
  evidenceRefs: AccountingEvidenceRef[];
  payload: TPayload;
  version: number;
  idempotencyKey: string;
  createdBy: AccountingActor;
  approvedBy?: AccountingActor | null;
  createdAt: string;
  updatedAt: string;
}

export interface BankStatementLine {
  id: string;
  companyId?: string | null;
  clientId?: string | null;
  bankAccountId?: string | null;
  journalId?: string | null;
  accountId?: string | null;
  date: string;
  amount: number | string;
  currency?: string | null;
  label?: string | null;
  reference?: string | null;
  partnerId?: string | null;
  externalTransactionId?: string | null;
  importBatchId?: string | null;
  state?: string | null;
  isReconciled?: boolean | null;
  matchedMoveLineIds?: string[] | null;
  locked?: boolean | null;
  odooCanUnlink?: boolean | null;
  createDate?: string | null;
  sequence?: number | string | null;
  metadata?: Record<string, unknown> | null;
}

export interface DuplicateDetectionOptions {
  clientId?: string | null;
  bankAccountId?: string | null;
  journalId?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  nearDateWindowDays?: number;
  minimumTextSimilarity?: number;
}

export interface DuplicateEvidence {
  amount: string;
  currency: string;
  dateRange: { from: string; to: string };
  bankAccountId: string | null;
  journalId: string | null;
  labelFingerprint: string | null;
  referenceFingerprint: string | null;
  partnerIds: string[];
  externalTransactionIds: string[];
  importBatchIds: string[];
  matchedFields: string[];
}

export interface DuplicateBankStatementLineCandidate {
  groupId: string;
  candidateLineIds: string[];
  recommendedLineIdToKeep: string;
  recommendedLineIdsToDelete: string[];
  riskLevel: DuplicateRiskLevel;
  evidence: DuplicateEvidence;
  deletionEligibilityStatus: DeletionEligibilityStatus;
  deletionEligibilityReasons: string[];
}

export interface DuplicateBankStatementLinePayload {
  duplicateCandidateLineIds: string[];
  recommendedLineIdToKeep: string;
  recommendedLineIdsToDelete: string[];
  riskLevel: DuplicateRiskLevel;
  deletionEligibilityStatus: DeletionEligibilityStatus;
  matchingEvidence: DuplicateEvidence;
}

export interface DeletionEligibilityOptions {
  periodLockDate?: string | null;
  allowPostedUnreconciled?: boolean;
}

export interface DeletionEligibility {
  lineId: string;
  status: DeletionEligibilityStatus;
  reasons: string[];
  checkedAt: string;
}

export interface OdooMutationContext {
  companyId: string;
  clientId: string;
  odooDatabase: string;
  staffUserId: string;
  idempotencyKey: string;
}

export interface OdooAccountingClient {
  getBankStatementLine(lineId: string, context: OdooMutationContext): Promise<BankStatementLine | null>;
  deleteBankStatementLine(lineId: string, context: OdooMutationContext): Promise<OdooDeleteResult>;
}

export interface VendorBill {
  id: string;
  state: "draft" | "posted" | "cancelled" | string;
  vendorId?: string | null;
  billDate?: string | null;
  amountTotal?: number | string | null;
  currency?: string | null;
  locked?: boolean | null;
  lineIds?: string[] | null;
  metadata?: Record<string, unknown> | null;
}

export interface ApCodingLineUpdate {
  lineId: string;
  accountId: string;
  taxIds?: string[];
  analyticDistribution?: Record<string, number>;
  label?: string | null;
  memo?: string | null;
}

export interface ApCodingPayload {
  billId: string;
  lineUpdates: ApCodingLineUpdate[];
  memo?: string | null;
}

export interface BankReconciliationPayload {
  statementLineId: string;
  action:
    | "match_existing"
    | "write_off"
    | "bank_fee"
    | "fx_difference"
    | "needs_human_review";
  targetMoveLineIds?: string[];
  paymentIds?: string[];
  writeOffAccountId?: string | null;
  amount?: number | string | null;
  currency?: string | null;
  memo?: string | null;
}

export interface OdooActionResult {
  action: string;
  applied: boolean;
  odooUserId?: string | null;
  message?: string | null;
  raw?: unknown;
}

export interface OdooApCodingClient {
  getVendorBill(billId: string, context: OdooMutationContext): Promise<VendorBill | null>;
  applyApCoding(payload: ApCodingPayload, context: OdooMutationContext): Promise<OdooActionResult>;
}

export interface OdooReconciliationClient {
  getBankStatementLine(lineId: string, context: OdooMutationContext): Promise<BankStatementLine | null>;
  applyBankReconciliation(payload: BankReconciliationPayload, context: OdooMutationContext): Promise<OdooActionResult>;
}

export interface OdooDeleteResult {
  lineId: string;
  deleted: boolean;
  odooUserId?: string | null;
  message?: string | null;
  raw?: unknown;
}

export interface AccountingAuditEvent {
  companyId: string;
  clientId: string;
  actorType: "staff" | "agent" | "system";
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  idempotencyKey?: string | null;
  details?: Record<string, unknown> | null;
  occurredAt: string;
}

export interface AccountingAuditSink {
  record(event: AccountingAuditEvent): Promise<void>;
}

export interface IdempotencyStore<TResult> {
  get(key: string): Promise<TResult | null>;
  set(key: string, result: TResult): Promise<void>;
}

export interface GuardedDuplicateDeletionRequest {
  companyId: string;
  clientId: string;
  odooDatabase: string;
  recommendationId: string;
  recommendationVersion: number;
  staffUserId: string;
  idempotencyKey: string;
  lineIdToKeep: string;
  lineIdsToDelete: string[];
  periodLockDate?: string | null;
}

export interface GuardedDuplicateDeletionResult {
  recommendationId: string;
  status: "applied" | "blocked" | "failed" | "already_applied";
  keptLineId: string;
  deletedLineIds: string[];
  deletionResults: OdooDeleteResult[];
  eligibility: DeletionEligibility[];
  auditEventIds?: string[];
  blockedReasons: string[];
  appliedAt?: string | null;
}

export interface GuardedApCodingApprovalRequest {
  companyId: string;
  clientId: string;
  odooDatabase: string;
  recommendationId: string;
  recommendationVersion: number;
  staffUserId: string;
  idempotencyKey: string;
  payload: ApCodingPayload;
}

export interface GuardedBankReconciliationApprovalRequest {
  companyId: string;
  clientId: string;
  odooDatabase: string;
  recommendationId: string;
  recommendationVersion: number;
  staffUserId: string;
  idempotencyKey: string;
  payload: BankReconciliationPayload;
  periodLockDate?: string | null;
}

export interface GuardedAccountingApprovalResult {
  recommendationId: string;
  status: "applied" | "blocked" | "failed" | "already_applied";
  action: string;
  odooResult?: OdooActionResult | null;
  blockedReasons: string[];
  appliedAt?: string | null;
}

export interface WorkpaperTabSpec {
  name: string;
  purpose: string;
  columns: string[];
  rows?: Array<Record<string, unknown>>;
  formulas?: Array<{ cell: string; formula: string; note?: string }>;
}

export interface WorkpaperSpec {
  title: string;
  clientId: string;
  period: string;
  createdBy: AccountingActor;
  tabs: WorkpaperTabSpec[];
  sourceRefs: AccountingEvidenceRef[];
}

export interface WorkpaperRecord {
  id: string;
  companyId: string;
  clientId: string;
  title: string;
  period: string;
  googleSheetId?: string | null;
  googleSheetUrl?: string | null;
  xlsxExportUrl?: string | null;
  status: "created" | "exported" | "failed";
  workpaper: WorkpaperSpec;
  createdBy: AccountingActor;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown> | null;
}
