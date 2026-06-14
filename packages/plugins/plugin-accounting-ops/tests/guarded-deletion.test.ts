import { describe, expect, it } from "vitest";
import {
  approveDuplicateBankStatementLineDeletion,
  MemoryIdempotencyStore,
} from "../src/guarded-deletion.js";
import type {
  AccountingAuditEvent,
  BankStatementLine,
  GuardedDuplicateDeletionResult,
  OdooAccountingClient,
} from "../src/types.js";

function makeRequest() {
  return {
    companyId: "company-1",
    clientId: "client-1",
    odooDatabase: "client_1_odoo",
    recommendationId: "rec-1",
    recommendationVersion: 1,
    staffUserId: "staff-1",
    idempotencyKey: "idem-1",
    lineIdToKeep: "line-keep",
    lineIdsToDelete: ["line-delete"],
  };
}

function fakeOdoo(lines: Record<string, BankStatementLine>) {
  const deleted: string[] = [];
  const client: OdooAccountingClient = {
    async getBankStatementLine(lineId) {
      return lines[lineId] ?? null;
    },
    async deleteBankStatementLine(lineId) {
      deleted.push(lineId);
      return { lineId, deleted: true, odooUserId: "odoo-bot" };
    },
  };
  return { client, deleted };
}

describe("guarded duplicate deletion approval", () => {
  it("revalidates live Odoo state before deleting eligible duplicate lines", async () => {
    const odoo = fakeOdoo({
      "line-delete": {
        id: "line-delete",
        date: "2026-06-12",
        amount: 100,
        state: "draft",
        isReconciled: false,
        matchedMoveLineIds: [],
        odooCanUnlink: true,
      },
    });
    const auditEvents: AccountingAuditEvent[] = [];

    const result = await approveDuplicateBankStatementLineDeletion({
      request: makeRequest(),
      odoo: odoo.client,
      audit: { record: async (event) => { auditEvents.push(event); } },
    });

    expect(result.status).toBe("applied");
    expect(result.deletedLineIds).toEqual(["line-delete"]);
    expect(odoo.deleted).toEqual(["line-delete"]);
    expect(auditEvents.map((event) => event.action)).toEqual([
      "duplicate_bank_statement_line.delete_requested",
      "duplicate_bank_statement_line.delete_applied",
    ]);
  });

  it("blocks deletion when the live Odoo line is already reconciled", async () => {
    const odoo = fakeOdoo({
      "line-delete": {
        id: "line-delete",
        date: "2026-06-12",
        amount: 100,
        state: "draft",
        isReconciled: true,
        matchedMoveLineIds: [],
        odooCanUnlink: true,
      },
    });

    const result = await approveDuplicateBankStatementLineDeletion({
      request: makeRequest(),
      odoo: odoo.client,
      audit: { record: async () => undefined },
    });

    expect(result.status).toBe("blocked");
    expect(result.deletedLineIds).toEqual([]);
    expect(odoo.deleted).toEqual([]);
    expect(result.blockedReasons).toEqual(["line-delete:line_is_reconciled"]);
  });

  it("uses the idempotency key to prevent repeated deletes", async () => {
    const odoo = fakeOdoo({
      "line-delete": {
        id: "line-delete",
        date: "2026-06-12",
        amount: 100,
        state: "draft",
        isReconciled: false,
        matchedMoveLineIds: [],
        odooCanUnlink: true,
      },
    });
    const store = new MemoryIdempotencyStore<GuardedDuplicateDeletionResult>();
    const input = {
      request: makeRequest(),
      odoo: odoo.client,
      audit: { record: async () => undefined },
      idempotencyStore: store,
    };

    await approveDuplicateBankStatementLineDeletion(input);
    const second = await approveDuplicateBankStatementLineDeletion(input);

    expect(second.status).toBe("already_applied");
    expect(odoo.deleted).toEqual(["line-delete"]);
  });
});
