# Where the rows come from

Every countable message is a row in TP's `VidaSmsMessage` table
(`reference/prisma/VidaSmsMessage.prisma`). Four code paths write to it. Three are webhooks.

| | Route (in `reference/app/api/...`) | Called by | Direction | How the agent is identified | Rows written |
|---|---|---|---|---|---|
| **A** | `webhooks/vida/sms` | Vida, when an agent runs its `webhook` function during a call/chat | outbound | body `agentUserId` = the agent's Vida account id | one per recipient |
| **B** | `webhooks/sms/inbound/[orgId]/[token]` | Axion SMS API, when a text arrives on the customer's number | inbound | the org's configured inbound agent (one agent per org gets all inbound texts) | one |
| **C** | `webhooks/vida/reply/[orgId]/[token]` | Vida, when the agent replies to an inbound text | outbound | body `from` = the agent's Vida account id | one |
| — | `team/vida/orgs/[orgId]/sms/test` | TP staff pressing "Send test text" | outbound | none (`agentId` and `vidaAccountId` are null) | one — **never counted** |

The agent identity exists only in these webhook payloads / TP config. The Axion SMS API itself
sees just the customer's account and from-number, so it cannot attribute a message to an agent
on its own.

## Columns that matter for counting

| Column | Meaning |
|---|---|
| `orgId` | TP id of the customer org that owns the agent. |
| `agentId` | TP id of the agent. Null = no agent (staff test send, or inbound with no agent configured). |
| `vidaAccountId` | Vida's numeric account id for the agent. Set together with `agentId`. **Use this as the agent key.** |
| `direction` | `outbound` or `inbound`. |
| `status` | See below. |
| `providerSid` | The Axion SMS API message sid. Outbound: the `sid` returned by `Messages.json`. Inbound: the webhook's `MessageSid`. Shared by every row of one group send. |
| `mediaUrls` | Media attached to the message (outbound: what TP told the SMS API to attach; inbound: `MediaUrl0..N`). Empty array = plain SMS. |
| `recipients` | Full recipient list of the send (length N for a group). Informational. |
| `groupSid` | Same as `providerSid` on group sends, null otherwise. Informational. |
| `createdAt` | Row creation time, UTC. The time window is applied to this. |

## Status values

| Status | Written when | Counted |
|---|---|---|
| `sent`, `queued` | Outbound: the SMS API accepted the send; the value is whatever `Messages.json` returned. TP never updates it afterwards (no delivery callback is handled). | yes |
| `received` | Inbound: stored and an agent is configured for it. | yes |
| `blocked` | Outbound: a TP rate cap stopped it. Nothing was sent. | no |
| `failed` | Outbound: the SMS API rejected the send. Inbound: the text was stored but forwarding it to Vida failed. | no |
| `pending` | Route C only: row claimed before the send (dedupe). Becomes `sent`/`queued`/`failed`/`blocked`. | no |
| `unrouted` | Inbound: the org has no inbound agent configured. | no |

## Why one group text is several rows

Route A sends a group text as **one** `Messages.json` call with a comma-joined `To`. The SMS
API returns one `sid`. TP writes one row per recipient so each number is searchable, and puts
the same `sid` in `providerSid` on all of them. That is why counting rows over-counts and
counting distinct `providerSid` is correct.

## Duplicates are already handled at write time

- Route B ignores a webhook whose `MessageSid` already has an inbound row for that org.
- Route C has a unique constraint on Vida's reply `uuid`; a retried reply never writes a second row.

So no extra de-duplication is needed when counting, beyond the `providerSid` grouping.
