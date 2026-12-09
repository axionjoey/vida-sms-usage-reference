#!/usr/bin/env bash
# Runs sql/per-agent-counts.sql against fixtures/messages.json in a throwaway
# Postgres container and diffs the result with fixtures/expected.json.
# Needs: docker, node. Usage: sql/test-fixtures.sh
set -euo pipefail
cd "$(dirname "$0")/.."
NAME=vida-sms-usage-sqltest-$$
GOT=$(mktemp)
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=x postgres:16-alpine >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -f "$GOT"' EXIT
for _ in $(seq 1 30); do
  docker exec "$NAME" psql -U postgres -tAc 'select 1' >/dev/null 2>&1 && break
  sleep 1
done
sleep 1
docker exec -i "$NAME" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE "VidaSmsMessage" (
  id text PRIMARY KEY, "orgId" text NOT NULL, "agentId" text, "vidaAccountId" integer,
  direction text NOT NULL DEFAULT 'outbound', "toNumber" text NOT NULL, "fromNumber" text,
  body text NOT NULL DEFAULT '', "providerSid" text, status text NOT NULL,
  "mediaUrls" text[] NOT NULL DEFAULT '{}', recipients text[] NOT NULL DEFAULT '{}',
  "groupSid" text, "createdAt" timestamp(3) NOT NULL
);
CREATE TABLE raw (doc jsonb);
SQL
node -e 'process.stdout.write(JSON.stringify(JSON.parse(require("fs").readFileSync("fixtures/messages.json","utf8"))).replace(/\\/g,"\\\\")+"\n")' \
  | docker exec -i "$NAME" psql -U postgres -q -v ON_ERROR_STOP=1 -c 'COPY raw FROM STDIN'
docker exec -i "$NAME" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO "VidaSmsMessage" (id,"orgId","agentId","vidaAccountId",direction,"toNumber","fromNumber","providerSid",status,"mediaUrls",recipients,"groupSid","createdAt")
SELECT r->>'id', r->>'orgId', r->>'agentId', (r->>'vidaAccountId')::int, r->>'direction', r->>'toNumber', r->>'fromNumber',
       r->>'providerSid', r->>'status',
       ARRAY(SELECT jsonb_array_elements_text(r->'mediaUrls')), ARRAY(SELECT jsonb_array_elements_text(r->'recipients')),
       r->>'groupSid', (r->>'createdAt')::timestamptz AT TIME ZONE 'UTC'
FROM raw, jsonb_array_elements(doc) r;
SQL
START=$(node -p 'require("./fixtures/expected.json").range.start')
END=$(node -p 'require("./fixtures/expected.json").range.end')
{ echo "SET TIME ZONE 'UTC'; SELECT coalesce(json_agg(t), '[]')::jsonb FROM ("; sed -e '/^--/d' -e 's/;[[:space:]]*$//' sql/per-agent-counts.sql; echo ") t;"; } \
  | docker exec -i "$NAME" psql -U postgres -tA -v ON_ERROR_STOP=1 -v start="$START" -v end="$END" | grep '^\[' > "$GOT"
node -e '
const assert = require("assert");
const got = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
assert.deepStrictEqual(got, require("./fixtures/expected.json").counts);
console.log("SQL OK — matches fixtures/expected.json:"); console.table(got);
' "$GOT"
