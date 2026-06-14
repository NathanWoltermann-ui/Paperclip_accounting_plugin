import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";

describe("accounting ops worker", () => {
  it("lets agents identify duplicate bank statement lines without mutating Odoo", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const result = await harness.executeTool<{
      data: { candidates: Array<{ recommendedLineIdsToDelete: string[] }> };
    }>("accounting.identify_duplicate_bank_statement_lines", {
      clientId: "client-1",
      statementLines: [
        {
          id: "line-1",
          clientId: "client-1",
          date: "2026-06-12",
          amount: 10,
          currency: "USD",
          bankAccountId: "bank-1",
          label: "Bank fee",
          externalTransactionId: "txn-1",
          state: "draft",
          isReconciled: false,
          matchedMoveLineIds: [],
        },
        {
          id: "line-2",
          clientId: "client-1",
          date: "2026-06-12",
          amount: 10,
          currency: "USD",
          bankAccountId: "bank-1",
          label: "Bank fee",
          externalTransactionId: "txn-1",
          state: "draft",
          isReconciled: false,
          matchedMoveLineIds: [],
        },
      ],
    });

    expect(result.data.candidates).toHaveLength(1);
    expect(result.data.candidates[0]?.recommendedLineIdsToDelete).toEqual(["line-2"]);
    expect(harness.activity[0]?.message).toContain("Identified 1 duplicate");
  });

  it("creates duplicate recommendations through the staff action path", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const result = await harness.performAction<{
      recommendations: Array<{ workflowType: string; status: string }>;
    }>("find-duplicate-bank-statement-lines", {
      companyId: "company-1",
      clientId: "client-1",
      statementLines: [
        {
          id: "line-1",
          clientId: "client-1",
          date: "2026-06-12",
          amount: 10,
          currency: "USD",
          bankAccountId: "bank-1",
          label: "Bank fee",
          externalTransactionId: "txn-1",
          state: "draft",
          isReconciled: false,
          matchedMoveLineIds: [],
        },
        {
          id: "line-2",
          clientId: "client-1",
          date: "2026-06-12",
          amount: 10,
          currency: "USD",
          bankAccountId: "bank-1",
          label: "Bank fee",
          externalTransactionId: "txn-1",
          state: "draft",
          isReconciled: false,
          matchedMoveLineIds: [],
        },
      ],
    }, {
      companyId: "company-1",
      actor: { type: "user", userId: "staff-1" },
    });

    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0]).toMatchObject({
      workflowType: "duplicate_bank_statement_line",
      status: "ready_for_review",
    });
  });

  it("approves duplicate deletion through the board-only route and mutation proxy", async () => {
    const harness = createTestHarness({
      manifest,
      config: {
        odooMutationProxyUrl: "https://accounting.example.test/odoo/mutate",
        odooMutationProxySecretRef: "odoo-mutation-token",
      },
    });
    const proxyCalls: Array<{ action: string; lineId: string; headers: Record<string, string> }> = [];
    harness.ctx.http.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string; lineId: string };
      proxyCalls.push({
        action: body.action,
        lineId: body.lineId,
        headers: init?.headers as Record<string, string>,
      });
      if (body.action === "get_bank_statement_line") {
        return new Response(JSON.stringify({
          bankStatementLine: {
            id: body.lineId,
            date: "2026-06-12",
            amount: 10,
            currency: "USD",
            state: "draft",
            isReconciled: false,
            matchedMoveLineIds: [],
            odooCanUnlink: true,
          },
        }), { status: 200 });
      }
      if (body.action === "delete_bank_statement_line") {
        return new Response(JSON.stringify({ deleted: true, odooUserId: "odoo-bot" }), { status: 200 });
      }
      return new Response("unsupported", { status: 422 });
    };
    await plugin.definition.setup(harness.ctx);
    const created = await harness.performAction<{
      recommendations: Array<{ id: string; version: number }>;
    }>("find-duplicate-bank-statement-lines", {
      companyId: "company-1",
      clientId: "client-1",
      statementLines: [
        {
          id: "line-1",
          clientId: "client-1",
          date: "2026-06-12",
          amount: 10,
          currency: "USD",
          bankAccountId: "bank-1",
          label: "Bank fee",
          externalTransactionId: "txn-1",
          state: "draft",
          isReconciled: false,
          matchedMoveLineIds: [],
        },
        {
          id: "line-2",
          clientId: "client-1",
          date: "2026-06-12",
          amount: 10,
          currency: "USD",
          bankAccountId: "bank-1",
          label: "Bank fee",
          externalTransactionId: "txn-1",
          state: "draft",
          isReconciled: false,
          matchedMoveLineIds: [],
        },
      ],
    }, {
      companyId: "company-1",
      actor: { type: "user", userId: "staff-1" },
    });

    const recommendation = created.recommendations[0];
    const response = await plugin.definition.onApiRequest?.({
      routeKey: "approve-recommendation",
      method: "POST",
      path: `/recommendations/${recommendation.id}/approve`,
      params: { recommendationId: recommendation.id },
      query: {},
      body: {
        companyId: "company-1",
        odooDatabase: "client_1_odoo",
        recommendationVersion: recommendation.version,
        idempotencyKey: "approve-duplicate-line-2",
      },
      actor: {
        actorType: "user",
        actorId: "staff-1",
        userId: "staff-1",
        agentId: null,
        runId: null,
      },
      companyId: "company-1",
      headers: {},
    });

    expect(response?.status).toBe(200);
    expect(response?.body).toMatchObject({
      recommendation: { status: "applied" },
      result: {
        status: "applied",
        deletedLineIds: ["line-2"],
      },
    });
    expect(proxyCalls.map((call) => `${call.action}:${call.lineId}`)).toEqual([
      "get_bank_statement_line:line-2",
      "delete_bank_statement_line:line-2",
    ]);
    expect(proxyCalls[0]?.headers.authorization).toBe("Bearer resolved:odoo-mutation-token");
  });

  it("approves AP coding through live bill revalidation and mutation proxy", async () => {
    const harness = createTestHarness({
      manifest,
      config: {
        odooMutationProxyUrl: "https://accounting.example.test/odoo/mutate",
      },
    });
    const proxyActions: string[] = [];
    harness.ctx.http.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
      proxyActions.push(body.action);
      if (body.action === "get_vendor_bill") {
        return new Response(JSON.stringify({
          vendorBill: {
            id: "bill-1",
            state: "draft",
            lineIds: ["bill-line-1"],
          },
        }), { status: 200 });
      }
      if (body.action === "apply_ap_coding") {
        return new Response(JSON.stringify({ applied: true, odooUserId: "odoo-bot" }), { status: 200 });
      }
      return new Response("unsupported", { status: 422 });
    };
    await plugin.definition.setup(harness.ctx);

    const created = await harness.executeTool<{
      data: { recommendation: { id: string; version: number } };
    }>("recommendation.create", {
      clientId: "client-1",
      workflowType: "ap_coding",
      sourceRecordType: "account.move",
      sourceRecordId: "bill-1",
      suggestedAction: "Code bill line to office expense",
      confidence: 0.91,
      rationale: "Vendor history and bill description match office expense.",
      payload: {
        billId: "bill-1",
        lineUpdates: [{ lineId: "bill-line-1", accountId: "6000", taxIds: ["vat-19"] }],
      },
    }, { companyId: "company-1" });

    const response = await plugin.definition.onApiRequest?.({
      routeKey: "approve-recommendation",
      method: "POST",
      path: `/recommendations/${created.data.recommendation.id}/approve`,
      params: { recommendationId: created.data.recommendation.id },
      query: {},
      body: {
        companyId: "company-1",
        odooDatabase: "client_1_odoo",
        recommendationVersion: created.data.recommendation.version,
      },
      actor: {
        actorType: "user",
        actorId: "staff-1",
        userId: "staff-1",
        agentId: null,
        runId: null,
      },
      companyId: "company-1",
      headers: {},
    });

    expect(response?.status).toBe(200);
    expect(response?.body).toMatchObject({
      recommendation: { status: "applied" },
      result: { status: "applied", action: "ap_coding.apply" },
    });
    expect(proxyActions).toEqual(["get_vendor_bill", "apply_ap_coding"]);
  });

  it("approves bank reconciliation through live statement-line revalidation and mutation proxy", async () => {
    const harness = createTestHarness({
      manifest,
      config: {
        odooMutationProxyUrl: "https://accounting.example.test/odoo/mutate",
      },
    });
    const proxyActions: string[] = [];
    harness.ctx.http.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string; lineId?: string };
      proxyActions.push(body.action);
      if (body.action === "get_bank_statement_line") {
        return new Response(JSON.stringify({
          bankStatementLine: {
            id: body.lineId,
            date: "2026-06-12",
            amount: 100,
            currency: "USD",
            state: "draft",
            isReconciled: false,
            matchedMoveLineIds: [],
          },
        }), { status: 200 });
      }
      if (body.action === "apply_bank_reconciliation") {
        return new Response(JSON.stringify({ applied: true, odooUserId: "odoo-bot" }), { status: 200 });
      }
      return new Response("unsupported", { status: 422 });
    };
    await plugin.definition.setup(harness.ctx);

    const created = await harness.executeTool<{
      data: { recommendation: { id: string; version: number } };
    }>("recommendation.create", {
      clientId: "client-1",
      workflowType: "bank_reconciliation",
      sourceRecordType: "account.bank.statement.line",
      sourceRecordId: "line-1",
      suggestedAction: "Match statement line to open invoice",
      confidence: 0.88,
      rationale: "Amount, partner, and reference match the invoice.",
      payload: {
        statementLineId: "line-1",
        action: "match_existing",
        targetMoveLineIds: ["aml-1"],
      },
    }, { companyId: "company-1" });

    const response = await plugin.definition.onApiRequest?.({
      routeKey: "approve-recommendation",
      method: "POST",
      path: `/recommendations/${created.data.recommendation.id}/approve`,
      params: { recommendationId: created.data.recommendation.id },
      query: {},
      body: {
        companyId: "company-1",
        odooDatabase: "client_1_odoo",
        recommendationVersion: created.data.recommendation.version,
      },
      actor: {
        actorType: "user",
        actorId: "staff-1",
        userId: "staff-1",
        agentId: null,
        runId: null,
      },
      companyId: "company-1",
      headers: {},
    });

    expect(response?.status).toBe(200);
    expect(response?.body).toMatchObject({
      recommendation: { status: "applied" },
      result: { status: "applied", action: "bank_reconciliation.apply" },
    });
    expect(proxyActions).toEqual(["get_bank_statement_line", "apply_bank_reconciliation"]);
  });

  it("creates and exports Google Sheets workpapers through the workpaper proxy", async () => {
    const harness = createTestHarness({
      manifest,
      config: {
        googleWorkpaperProxyUrl: "https://accounting.example.test/google/workpaper",
        googleWorkpaperProxySecretRef: "google-workpaper-token",
      },
    });
    const proxyCalls: Array<{ action: string; authorization?: string }> = [];
    harness.ctx.http.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
      const headers = init?.headers as Record<string, string>;
      proxyCalls.push({ action: body.action, authorization: headers.authorization });
      if (body.action === "create_google_sheet") {
        return new Response(JSON.stringify({
          googleSheetId: "sheet-1",
          googleSheetUrl: "https://docs.google.com/spreadsheets/d/sheet-1",
        }), { status: 200 });
      }
      if (body.action === "export_xlsx") {
        return new Response(JSON.stringify({
          xlsxExportUrl: "https://drive.google.com/export/sheet-1.xlsx",
        }), { status: 200 });
      }
      return new Response("unsupported", { status: 422 });
    };
    await plugin.definition.setup(harness.ctx);

    const createResponse = await plugin.definition.onApiRequest?.({
      routeKey: "create-workpaper",
      method: "POST",
      path: "/workpapers",
      params: {},
      query: {},
      body: {
        companyId: "company-1",
        clientId: "client-1",
        period: "2026-06",
        title: "June 2026 Close Workpaper",
      },
      actor: {
        actorType: "user",
        actorId: "staff-1",
        userId: "staff-1",
        agentId: null,
        runId: null,
      },
      companyId: "company-1",
      headers: {},
    });
    const workpaper = (createResponse?.body as { workpaper: { id: string } }).workpaper;

    const exportResponse = await plugin.definition.onApiRequest?.({
      routeKey: "export-workpaper-xlsx",
      method: "GET",
      path: `/workpapers/${workpaper.id}/export-xlsx`,
      params: { workpaperId: workpaper.id },
      query: { companyId: "company-1" },
      body: null,
      actor: {
        actorType: "user",
        actorId: "staff-1",
        userId: "staff-1",
        agentId: null,
        runId: null,
      },
      companyId: "company-1",
      headers: {},
    });

    expect(createResponse?.status).toBe(201);
    expect(exportResponse?.body).toMatchObject({
      workpaper: {
        status: "exported",
        xlsxExportUrl: "https://drive.google.com/export/sheet-1.xlsx",
      },
    });
    expect(proxyCalls).toEqual([
      { action: "create_google_sheet", authorization: "Bearer resolved:google-workpaper-token" },
      { action: "export_xlsx", authorization: "Bearer resolved:google-workpaper-token" },
    ]);
  });

  it("creates a Paperclip issue and wakeup when staff asks an agent for AP coding", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const response = await plugin.definition.onApiRequest?.({
      routeKey: "agent-request",
      method: "POST",
      path: "/agent-requests",
      params: {},
      query: {},
      body: {
        companyId: "company-1",
        clientId: "client-1",
        intent: "suggest_ap_coding",
        billId: "bill-1",
      },
      actor: {
        actorType: "user",
        actorId: "staff-1",
        userId: "staff-1",
        agentId: null,
        runId: null,
      },
      companyId: "company-1",
      headers: {},
    });

    expect(response?.status).toBe(201);
    expect(response?.body).toMatchObject({
      managedAgentKey: "ap-coding-agent",
      issue: {
        title: "Prepare AP coding recommendations for client-1",
        status: "todo",
      },
      wakeup: { queued: true },
    });
  });
});
