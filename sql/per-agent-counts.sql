-- Per-agent SMS/MMS counts for Vida AI agents (PostgreSQL, Team Portal schema).
-- Same rules as src/count.mjs — see docs/02-counting-rules.md.
--
-- Parameters (psql: -v start=... -v end=...), both INCLUSIVE, compared to "createdAt" (UTC):
--   :'start'  e.g. 2026-11-01T00:00:00Z
--   :'end'    e.g. 2026-11-30T23:59:59.999Z
--
-- Read-only. One output row per agent that has at least one counted message.

WITH calls AS (
  -- One row per webhook call: a group text's N rows share a "providerSid";
  -- a row with no sid is its own call (keyed by its id).
  SELECT
    "orgId",
    "vidaAccountId",
    direction,
    COALESCE('sid:' || "providerSid", 'row:' || id)  AS call_key,
    bool_or(cardinality("mediaUrls") > 0)            AS is_mms
  FROM "VidaSmsMessage"
  WHERE status IN ('sent', 'queued', 'received')      -- blocked/failed/pending/unrouted never count
    AND direction IN ('outbound', 'inbound')
    AND "agentId" IS NOT NULL                         -- excludes staff test sends + unrouted inbound
    AND "vidaAccountId" IS NOT NULL
    AND "createdAt" >= :'start'::timestamptz
    AND "createdAt" <= :'end'::timestamptz
  GROUP BY "orgId", "vidaAccountId", direction, call_key
)
SELECT
  "orgId",
  "vidaAccountId",
  COUNT(*) FILTER (WHERE direction = 'outbound' AND NOT is_mms) AS "smsOut",
  COUNT(*) FILTER (WHERE direction = 'outbound' AND is_mms)     AS "mmsOut",
  COUNT(*) FILTER (WHERE direction = 'inbound'  AND NOT is_mms) AS "smsIn",
  COUNT(*) FILTER (WHERE direction = 'inbound'  AND is_mms)     AS "mmsIn"
FROM calls
GROUP BY "orgId", "vidaAccountId"
ORDER BY "orgId", "vidaAccountId";
