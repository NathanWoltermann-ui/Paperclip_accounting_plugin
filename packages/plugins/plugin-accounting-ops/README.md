# Accounting Ops Plugin

This package is the first implementation slice for the AI accounting assistant MVP.

It provides:

- Paperclip managed agents, routines, and a project for accounting operations.
- Agent tools for read-only Odoo access, recommendation creation, deterministic duplicate-bank-line detection, and Google Sheets workpaper creation.
- Board-only API routes for agent requests, recommendation approval/rejection, workpaper creation, and `.xlsx` export.
- Typed domain services for duplicate bank statement line detection, AP coding approval, bank reconciliation approval, and staff-approved guarded deletion.
- No agent-facing Odoo write or delete tools.

The intended production shape is:

1. Paperclip agents use read-only tools to prepare recommendations.
2. The staff dashboard lists recommendations and collects explicit human approval.
3. The dashboard backend calls the exported guarded deletion/coding/reconciliation services.
4. The backend revalidates live Odoo state immediately before any mutation and records audit events.

The plugin can call firm-owned proxy services for Odoo reads, staff-approved Odoo mutations, and Google Sheets workpaper creation through the `odooReadProxyUrl`, `odooMutationProxyUrl`, and `googleWorkpaperProxyUrl` instance settings. Those proxy services should own the real Odoo/Google credentials and enforce client-level authorization.

## Board API routes

The plugin declares board-only routes under Paperclip's plugin API mount:

- `POST /recommendations/:recommendationId/approve`
- `POST /recommendations/:recommendationId/reject`
- `GET /recommendations/:recommendationId`
- `GET /recommendations`
- `POST /workpapers`
- `GET /workpapers/:workpaperId/export-xlsx`
- `POST /agent-requests`

The approve route supports the MVP workflows:

- `ap_coding`
- `bank_reconciliation`
- `duplicate_bank_statement_line`

It requires:

- `companyId`
- `odooDatabase`
- optional `recommendationVersion`, checked against the stored recommendation
- optional `idempotencyKey`
- for duplicate deletion, optional override `lineIdToKeep` and `lineIdsToDelete`
- for AP/reconciliation, optional override `payload`
- optional `periodLockDate`

Approval calls guarded services. They re-read the relevant live Odoo record through the mutation proxy before applying anything.

`POST /agent-requests` supports:

- `suggest_ap_coding`
- `suggest_bank_reconciliation`
- `find_duplicate_bank_statement_lines`
- `create_workpaper` / `create_working_paper`
- `run_month_end_checks`

When `find_duplicate_bank_statement_lines` includes `statementLines`, the plugin creates recommendations immediately using deterministic detection. Otherwise, agent requests create a Paperclip issue assigned to the relevant managed agent and queue a wakeup.

## Odoo mutation proxy contract

The mutation proxy receives `POST` JSON:

```json
{
  "action": "get_bank_statement_line",
  "lineId": "123",
  "context": {
    "companyId": "paperclip-company-id",
    "clientId": "client-id",
    "odooDatabase": "client_odoo_db",
    "staffUserId": "staff-user-id",
    "idempotencyKey": "stable-key"
  }
}
```

For delete:

```json
{
  "action": "delete_bank_statement_line",
  "lineId": "123",
  "context": {
    "companyId": "paperclip-company-id",
    "clientId": "client-id",
    "odooDatabase": "client_odoo_db",
    "staffUserId": "staff-user-id",
    "idempotencyKey": "stable-key"
  }
}
```

The proxy must enforce staff authorization, client/database mapping, Odoo bot-user policy, and Odoo-side delete safety. The plugin still performs its own live state guard before calling delete.

For AP coding:

```json
{
  "action": "get_vendor_bill",
  "billId": "bill-123",
  "context": {
    "companyId": "paperclip-company-id",
    "clientId": "client-id",
    "odooDatabase": "client_odoo_db",
    "staffUserId": "staff-user-id",
    "idempotencyKey": "stable-key"
  }
}
```

```json
{
  "action": "apply_ap_coding",
  "payload": {
    "billId": "bill-123",
    "lineUpdates": [
      {
        "lineId": "line-1",
        "accountId": "6000",
        "taxIds": ["vat-19"],
        "analyticDistribution": { "dept-admin": 100 }
      }
    ]
  },
  "context": {
    "companyId": "paperclip-company-id",
    "clientId": "client-id",
    "odooDatabase": "client_odoo_db",
    "staffUserId": "staff-user-id",
    "idempotencyKey": "stable-key"
  }
}
```

For bank reconciliation:

```json
{
  "action": "apply_bank_reconciliation",
  "payload": {
    "statementLineId": "st-line-123",
    "action": "match_existing",
    "targetMoveLineIds": ["aml-1"]
  },
  "context": {
    "companyId": "paperclip-company-id",
    "clientId": "client-id",
    "odooDatabase": "client_odoo_db",
    "staffUserId": "staff-user-id",
    "idempotencyKey": "stable-key"
  }
}
```

## Google workpaper proxy contract

Create:

```json
{
  "action": "create_google_sheet",
  "companyId": "paperclip-company-id",
  "clientId": "client-id",
  "period": "2026-06",
  "title": "June 2026 Close Workpaper",
  "driveFolderId": "optional-client-folder",
  "workpaper": {
    "title": "June 2026 Close Workpaper",
    "clientId": "client-id",
    "period": "2026-06",
    "tabs": []
  }
}
```

Export:

```json
{
  "action": "export_xlsx",
  "companyId": "paperclip-company-id",
  "clientId": "client-id",
  "workpaperId": "paperclip-workpaper-id",
  "googleSheetId": "google-sheet-id"
}
```
