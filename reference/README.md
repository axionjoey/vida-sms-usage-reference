# reference/ — verbatim Team Portal files

Copied from the Axion Team Portal repo at commit `fd195d22` (branch `scaffold-quoting-system`,
2026-12-09). Paths mirror the source tree. One customer name in a comment was replaced with a
placeholder; no logic was changed. These files import TP internals (`@/lib/db`, `@/lib/env`,
…) and are here to read, not to run.

| File | Role |
|---|---|
| `app/api/webhooks/vida/sms/route.ts` | Route A — Vida `webhook` function → outbound send. One row per recipient, shared `providerSid`. |
| `app/api/webhooks/sms/inbound/[orgId]/[token]/route.ts` | Route B — SMS API inbound webhook → row, then forward to Vida. |
| `app/api/webhooks/vida/reply/[orgId]/[token]/route.ts` | Route C — Vida reply webhook → outbound send. |
| `app/api/team/vida/orgs/[orgId]/sms/test/route.ts` | Staff "Send test text" — writes a row with no agent (never counted). |
| `lib/vida/usage.sms-slice.ts` | TP's current counting code (per org, no MMS split) — slice of `lib/vida/usage.ts`. |
| `prisma/VidaSmsMessage.prisma` | The table model. |

For the full bridge (auth, rate caps, SMS API client, Vida agent configuration) see the
separate `vida-sms-bridge-reference` repo.
