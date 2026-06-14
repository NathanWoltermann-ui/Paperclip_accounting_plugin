import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import manifest from "../src/manifest.js";

describe("accounting ops manifest", () => {
  it("declares valid Paperclip plugin surfaces", () => {
    expect(pluginManifestV1Schema.parse(manifest)).toMatchObject({
      id: "accountify.accounting-ops",
      projects: [expect.objectContaining({ projectKey: "accounting-ai-ops" })],
    });
    expect(manifest.agents?.map((agent) => agent.agentKey)).toEqual([
      "ap-coding-agent",
      "reconciliation-agent",
      "duplicate-bank-line-agent",
      "working-paper-agent",
      "month-end-check-agent",
    ]);
    expect(manifest.routines?.map((routine) => routine.routineKey)).toEqual([
      "ap-coding-review",
      "bank-reconciliation-review",
      "duplicate-bank-line-review",
      "working-paper-refresh",
      "month-end-close-checks",
    ]);
    expect(manifest.apiRoutes?.map((route) => route.routeKey)).toEqual([
      "agent-request",
      "get-recommendation",
      "list-recommendations",
      "approve-recommendation",
      "reject-recommendation",
      "create-workpaper",
      "export-workpaper-xlsx",
    ]);
  });

  it("does not expose any agent-facing Odoo write or delete tool", () => {
    const toolNames = manifest.tools?.map((tool) => tool.name) ?? [];

    expect(toolNames).toEqual(expect.arrayContaining([
      "odoo.read_vendor_bills",
      "odoo.read_bill_lines",
      "odoo.read_bank_statement_lines",
      "odoo.read_open_items",
      "odoo.read_chart_of_accounts",
      "accounting.identify_duplicate_bank_statement_lines",
      "recommendation.create",
      "workpaper.create_google_sheet",
    ]));
    expect(toolNames.some((name) => /^odoo\.(write|delete|unlink|post|reconcile)/.test(name))).toBe(false);
  });
});
