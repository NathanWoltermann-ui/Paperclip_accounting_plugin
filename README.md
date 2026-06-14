# Paperclip Accounting Plugin

Paperclip plugin package for the AI Accounting Assistant MVP.

The implementation lives in:

```text
packages/plugins/plugin-accounting-ops
```

It provides the accounting orchestration layer for:

- AP/vendor bill coding recommendations.
- Bank and credit-card reconciliation recommendations.
- Duplicate bank statement line detection.
- Working paper creation handoff.
- Month-end checks scaffolding.

The plugin is designed so agents can prepare recommendations but cannot directly approve, delete, post, reconcile, or mutate Odoo records. Staff approval and guarded Odoo mutation remain owned by the staff admin dashboard backend.

See [`packages/plugins/plugin-accounting-ops/README.md`](packages/plugins/plugin-accounting-ops/README.md) for the detailed plugin contract.
