import { describe, expect, it } from "vitest";
import {
  evaluateBankStatementLineDeletionEligibility,
  identifyDuplicateBankStatementLines,
} from "../src/duplicate-bank-lines.js";
import type { BankStatementLine } from "../src/types.js";

function line(input: Partial<BankStatementLine> & Pick<BankStatementLine, "id" | "date" | "amount">): BankStatementLine {
  return {
    currency: "USD",
    bankAccountId: "bank-1",
    journalId: "journal-1",
    label: "Stripe payout",
    state: "draft",
    isReconciled: false,
    matchedMoveLineIds: [],
    odooCanUnlink: true,
    ...input,
  };
}

describe("duplicate bank statement line detection", () => {
  it("groups exact duplicates by external transaction id and recommends keeping the oldest line", () => {
    const candidates = identifyDuplicateBankStatementLines([
      line({
        id: "line-new",
        date: "2026-06-11",
        amount: "100.00",
        externalTransactionId: "txn_123",
        createDate: "2026-06-12T08:00:00Z",
      }),
      line({
        id: "line-old",
        date: "2026-06-11",
        amount: 100,
        externalTransactionId: "txn_123",
        createDate: "2026-06-11T08:00:00Z",
      }),
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      riskLevel: "exact",
      candidateLineIds: ["line-old", "line-new"],
      recommendedLineIdToKeep: "line-old",
      recommendedLineIdsToDelete: ["line-new"],
      deletionEligibilityStatus: "eligible",
    });
    expect(candidates[0]?.evidence.externalTransactionIds).toEqual(["txn_123"]);
  });

  it("flags near-date similar-text duplicates as needs_review", () => {
    const candidates = identifyDuplicateBankStatementLines([
      line({ id: "line-a", date: "2026-06-11", amount: 42, label: "Stripe payout 123" }),
      line({ id: "line-b", date: "2026-06-12", amount: 42, label: "Stripe payout id 123" }),
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.riskLevel).toBe("needs_review");
    expect(candidates[0]?.evidence.matchedFields).toContain("labelSimilarity");
  });

  it("blocks deletion eligibility for reconciled, matched, locked, or period-locked lines", () => {
    const eligibility = evaluateBankStatementLineDeletionEligibility(
      line({
        id: "line-locked",
        date: "2026-05-31",
        amount: 100,
        isReconciled: true,
        matchedMoveLineIds: ["aml-1"],
        locked: true,
      }),
      { periodLockDate: "2026-05-31" },
    );

    expect(eligibility.status).toBe("ineligible");
    expect(eligibility.reasons).toEqual(expect.arrayContaining([
      "line_is_reconciled",
      "line_has_matched_move_lines",
      "line_is_locked",
      "line_date_is_on_or_before_period_lock_date",
    ]));
  });
});
