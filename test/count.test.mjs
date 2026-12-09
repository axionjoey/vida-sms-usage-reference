// Run: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { countByAgent } from "../src/count.mjs";

const load = (name) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));
const rows = load("messages.json");
const expected = load("expected.json");

test("fixture: per-agent SMS/MMS counts match expected", () => {
  assert.deepEqual(countByAgent(rows, expected.range), expected.counts);
});

test("group text = 1 call, not 1 per recipient", () => {
  const group = rows.filter((r) => r.providerSid === "SM003");
  assert.equal(group.length, 3);
  assert.deepEqual(countByAgent(group), [
    { orgId: "org_A", vidaAccountId: 1000001, smsOut: 1, mmsOut: 0, smsIn: 0, mmsIn: 0 },
  ]);
});

test("media makes the call MMS", () => {
  const [r] = countByAgent(rows.filter((r) => r.providerSid === "SM004"));
  assert.equal(r.mmsOut, 1);
  assert.equal(r.smsOut, 0);
});

test("blocked / failed / pending / unrouted / no-agent rows never count", () => {
  const dead = rows.filter(
    (r) => ["blocked", "failed", "pending", "unrouted"].includes(r.status) || r.agentId === null,
  );
  assert.equal(dead.length, 6);
  assert.deepEqual(countByAgent(dead), []);
});

test("range is inclusive on both ends", () => {
  const r = { ...rows[0], providerSid: "X", createdAt: "2026-11-30T23:59:59.999Z" };
  assert.equal(countByAgent([r], expected.range).length, 1);
  assert.equal(countByAgent([{ ...r, createdAt: "2026-12-01T00:00:00.000Z" }], expected.range).length, 0);
});

test("empty input", () => {
  assert.deepEqual(countByAgent([]), []);
});
