import type { AccountingActor, AccountingEvidenceRef, WorkpaperSpec } from "./types.js";

export function createCloseWorkpaperSpec(input: {
  title: string;
  clientId: string;
  period: string;
  createdBy: AccountingActor;
  sourceRefs?: AccountingEvidenceRef[];
}): WorkpaperSpec {
  return {
    title: input.title,
    clientId: input.clientId,
    period: input.period,
    createdBy: input.createdBy,
    sourceRefs: input.sourceRefs ?? [],
    tabs: [
      {
        name: "Summary",
        purpose: "Reviewer-facing close summary, exceptions, and sign-off notes.",
        columns: ["Area", "Status", "Exception Count", "Reviewer Notes"],
      },
      {
        name: "Source Data",
        purpose: "Immutable source extract references from Odoo, banks, and other systems.",
        columns: ["Source", "Record Type", "Record ID", "Date", "Amount", "Currency", "Reference"],
      },
      {
        name: "Calculations",
        purpose: "Formula-backed calculations used to support the working paper conclusion.",
        columns: ["Metric", "Formula", "Result", "Explanation"],
      },
      {
        name: "Exceptions",
        purpose: "Items that require human review before close completion.",
        columns: ["Severity", "Workflow", "Record ID", "Issue", "Suggested Action", "Owner", "Status"],
      },
      {
        name: "Audit Trail",
        purpose: "Trace of agent outputs, staff approvals, exports, and source refreshes.",
        columns: ["Timestamp", "Actor", "Action", "Entity Type", "Entity ID", "Details"],
      },
    ],
  };
}
