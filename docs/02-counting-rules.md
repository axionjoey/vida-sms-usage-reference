# Counting rules

Agreed with Joey on 2026-12-09. The reference implementation is `src/count.mjs`
(`python/count.py` and `sql/per-agent-counts.sql` are the same logic).

## Rules

| # | Rule | In code |
|---|---|---|
| 1 | Count only `status` in `sent`, `queued`, `received`. | `COUNTED_STATUSES` |
| 2 | Count only rows with an agent (`agentId` and `vidaAccountId` not null). | `isCountedRow` |
| 3 | Count only `direction` `outbound` or `inbound`. | `isCountedRow` |
| 4 | One webhook call = 1. Within one agent + direction, rows sharing a `providerSid` are one call. A row with no `providerSid` is its own call. | `callKey` |
| 5 | A call is **MMS** if any of its rows has a non-empty `mediaUrls`; otherwise **SMS**. | `hasMedia` |
| 6 | Group by `(orgId, vidaAccountId)`. | `countByAgent` |
| 7 | Window on `createdAt`, UTC, inclusive start and end. | `countByAgent` |

## Worked examples

| What happened | Rows | Result |
|---|---|---|
| Agent texts one person | 1 | 1 SMS out |
| Agent texts one person with a flyer image | 1 | 1 MMS out |
| Agent sends a group text to 3 people | 3 (same sid) | 1 SMS out |
| Agent sends a group text with an image to 2 people | 2 (same sid) | 1 MMS out |
| Person texts the agent's number | 1 | 1 SMS in |
| Person sends a photo | 1 | 1 MMS in |
| Agent replies to that text | 1 | 1 SMS out |
| Send stopped by a rate cap | 1+ `blocked` | 0 |
| SMS API rejected the send | 1+ `failed` | 0 |
| Staff "Send test text" | 1, no agent | 0 |
| Text arrives, org has no inbound agent | 1 `unrouted` | 0 |

## How this differs from what TP shows today

TP's own code (`reference/lib/vida/usage.sms-slice.ts`) applies rules 1–4 and 7 but reports
**per org**, with one combined count per direction (no SMS/MMS split). Rules 5 and 6 — the
per-agent grouping and the MMS split — are what this repo adds. Summing `sms + mms` over an
org's agents gives TP's per-org number, except in the corner case where two different agents'
rows share a `providerSid` (not expected to happen: a sid belongs to one send by one agent).

## Things to know before billing on these numbers

- **This is not a segment count.** A 600-character text is 1 here but several carrier
  segments. Likewise a group text is 1 here but N carrier messages. If billing must follow
  carrier segments or recipients, that is a different rule — ask before changing.
- **Inbound texts whose forward to Vida failed are not counted** (`failed`), although the
  carrier did deliver them to the number. The agent never saw them.
- **Outbound status is the send-time answer** from the SMS API (`queued`/`sent`). A message
  the carrier later fails to deliver still counts — TP does not process delivery callbacks.
- **A reply that was sent but whose row update failed stays `pending`** and is not counted.
  This needs a database error at the exact moment after a successful send; expected to be
  near zero. A `pending` row older than a few minutes is worth a look.
- **Inbound attribution is by org config at receive time**: all inbound texts for an org go
  to its single configured inbound agent. Changing that agent does not re-attribute old rows.
- **Inbound texts with no `MessageSid`** each count as their own call (they cannot be
  de-duplicated). The SMS API is expected to always send one; this is a fallback.
- **Do not use Vida's counters.** `/stats/usage` `inbound-message` / `outbound-message`
  track Vida's native SMS, which Axion does not use.
