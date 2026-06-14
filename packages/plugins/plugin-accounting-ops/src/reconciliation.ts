import type {
  BankStatementLine,
  DeletionEligibility,
  DeletionEligibilityOptions,
} from "./types.js";

export function evaluateBankStatementLineReconciliationEligibility(
  line: BankStatementLine | null | undefined,
  options: DeletionEligibilityOptions = {},
): DeletionEligibility {
  const checkedAt = new Date().toISOString();
  if (!line) {
    return {
      lineId: "unknown",
      status: "ineligible",
      reasons: ["bank_statement_line_not_found"],
      checkedAt,
    };
  }

  const reasons: string[] = [];
  if (line.isReconciled) reasons.push("line_is_already_reconciled");
  if ((line.matchedMoveLineIds ?? []).length > 0) reasons.push("line_already_has_matches");
  if (line.locked) reasons.push("line_is_locked");
  if (options.periodLockDate && line.date.slice(0, 10).localeCompare(options.periodLockDate.slice(0, 10)) <= 0) {
    reasons.push("line_date_is_on_or_before_period_lock_date");
  }

  return {
    lineId: line.id,
    status: reasons.length === 0 ? "eligible" : "ineligible",
    reasons,
    checkedAt,
  };
}
