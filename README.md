# vida-sms-usage-reference

How to count **SMS and MMS per Vida AI agent**, for the Axion dev team to port into their own system.

Axion does **not** use Vida's native SMS. Agents text through webhooks into the Axion Team Portal
(TP), which calls the Axion SMS API. So Vida's own message counters (`/stats/usage`
`inbound-message` / `outbound-message`) are always 0 for us and must not be used. The only
source of truth is the log row TP writes on every SMS webhook call.

## The rules (short version)

Count **webhook calls**, per agent, per direction, split by media:

1. Only statuses `sent`, `queued`, `received` count. `blocked`, `failed`, `pending`, `unrouted` do not.
2. Only rows tied to an agent count. Staff "Send test text" rows (no agent) do not.
3. Directions: `outbound` (agent → person) and `inbound` (person → agent).
4. **One webhook call = 1**, however many recipients. A group text writes one row per
   recipient, all sharing a `providerSid` — count distinct `providerSid`. A row with no
   `providerSid` is its own call.
5. A call with **at least one media URL is 1 MMS**; otherwise it is **1 SMS**. A group text
   with media is 1 MMS.
6. The agent key is `vidaAccountId` (Vida's numeric agent account id).
7. Time window is on `createdAt` (UTC), inclusive on both ends.

Output per agent: `smsOut`, `mmsOut`, `smsIn`, `mmsIn`.

Details, edge cases and open billing caveats: [`docs/02-counting-rules.md`](docs/02-counting-rules.md).
Where the rows come from and which webhook field identifies the agent:
[`docs/01-where-rows-come-from.md`](docs/01-where-rows-come-from.md).

## What's here

| Path | What |
|---|---|
| `src/count.mjs` | Reference implementation, zero dependencies (Node 18+). |
| `python/count.py` | Same logic in Python (standard library only). |
| `sql/per-agent-counts.sql` | Same logic as one read-only PostgreSQL query against the TP table. |
| `fixtures/messages.json` | 22 sample rows, one per case (each has a `note` saying what it proves). |
| `fixtures/expected.json` | The correct per-agent counts for those rows. Your port should reproduce this. |
| `test/`, `python/test_count.py`, `sql/test-fixtures.sh` | Tests: all three implementations against the same fixtures. |
| `reference/` | Verbatim TP source: the three webhook routes that write rows, the table model, TP's current counting code. Read-only context. |

## Run it

```bash
node --test                                   # JS tests
python3 -m unittest discover -s python        # Python tests
sql/test-fixtures.sh                          # SQL vs fixtures (needs docker)

node src/cli.mjs fixtures/messages.json 2026-11-01T00:00:00Z 2026-11-30T23:59:59.999Z
```

Expected output of the last command:

| orgId | vidaAccountId | smsOut | mmsOut | smsIn | mmsIn |
|---|---|---|---|---|---|
| org_A | 1000001 | 3 | 2 | 3 | 1 |
| org_A | 1000002 | 1 | 0 | 0 | 0 |
| org_B | 1000005 | 0 | 1 | 0 | 1 |

## Porting checklist

- [ ] Your counter reproduces `fixtures/expected.json` from `fixtures/messages.json`.
- [ ] Group text to N numbers counts 1, not N.
- [ ] Media present → MMS, not SMS (both directions).
- [ ] Blocked / failed / pending / unrouted / no-agent rows count 0.
- [ ] You are not reading any Vida-side SMS counter.

All ids, phone numbers and names in this repo are placeholders.
