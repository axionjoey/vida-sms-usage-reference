"""Per-agent SMS/MMS counting for Vida AI agents — Python port of src/count.mjs.

Input = rows (dicts) shaped like the Team Portal `VidaSmsMessage` table.
Rules: docs/02-counting-rules.md. Standard library only.
"""
from datetime import datetime

COUNTED_STATUSES = ("sent", "queued", "received")


def _ts(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.timestamp()
    return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()


def is_counted_row(row):
    if row.get("status") not in COUNTED_STATUSES:
        return False
    if row.get("direction") not in ("outbound", "inbound"):
        return False
    # Staff "Send test text" rows and unrouted inbound rows have no agent.
    if row.get("agentId") is None or row.get("vidaAccountId") is None:
        return False
    return True


def call_key(row):
    sid = row.get("providerSid")
    return f"sid:{sid}" if sid else f"row:{row['id']}"


def has_media(row):
    return len(row.get("mediaUrls") or []) > 0


def count_by_agent(rows, start=None, end=None):
    """Returns [{orgId, vidaAccountId, smsOut, mmsOut, smsIn, mmsIn}] sorted by
    orgId, vidaAccountId. `start`/`end` are INCLUSIVE and compared to createdAt."""
    start_ts = _ts(start)
    end_ts = _ts(end)
    agents = {}
    for row in rows:
        if not is_counted_row(row):
            continue
        at = _ts(row["createdAt"])
        if start_ts is not None and at < start_ts:
            continue
        if end_ts is not None and at > end_ts:
            continue
        agent = agents.setdefault(
            (row["orgId"], row["vidaAccountId"]), {"outbound": {}, "inbound": {}}
        )
        calls = agent[row["direction"]]
        key = call_key(row)
        calls[key] = calls.get(key, False) or has_media(row)

    result = []
    for (org_id, account_id), agent in sorted(agents.items()):
        out, inb = agent["outbound"].values(), agent["inbound"].values()
        result.append(
            {
                "orgId": org_id,
                "vidaAccountId": account_id,
                "smsOut": sum(1 for m in out if not m),
                "mmsOut": sum(1 for m in out if m),
                "smsIn": sum(1 for m in inb if not m),
                "mmsIn": sum(1 for m in inb if m),
            }
        )
    return result
