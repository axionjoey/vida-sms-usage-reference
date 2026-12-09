// SLICE of lib/vida/usage.ts @ fd195d22 — SMS counting only (lines 51-57, 92-144). Verbatim.

/** Message rows that actually represent a delivered/queued/received attempt
 * — blocked (rate-limited, nothing sent), failed, and unrouted rows are not
 * counted as messages. `"received"` (v2 Inc B) is an inbound-only status —
 * an outbound row is never `"received"` and an inbound row is never
 * `"sent"`/`"queued"`, so listing all three together is safe for both
 * `smsWhere` calls below (direction filters each independently). */
export const COUNTED_SMS_STATUSES = ["sent", "queued", "received"];

export type SmsCallCounts = { out: number; in: number };

/** Pure — number of SMS webhook CALLS in `rows`: a group text writes one row
 * per recipient sharing a `providerSid`, so distinct non-null sids count
 * once each, and null-sid rows count individually. */
export function countDistinctSmsCalls(rows: { providerSid: string | null }[]): number {
  const sids = new Set<string>();
  let nulls = 0;
  for (const r of rows) {
    if (r.providerSid) sids.add(r.providerSid);
    else nulls += 1;
  }
  return sids.size + nulls;
}

/** Pure — per-org out/in webhook-call counts from raw rows. Outbound rows
 * without an agent (staff test sends) and non-counted statuses are ignored. */
export function tallySmsCallsByOrg(
  rows: { orgId: string; direction: string; agentId: string | null; status: string; providerSid: string | null }[],
): Record<string, SmsCallCounts> {
  const buckets = new Map<string, { out: { providerSid: string | null }[]; in: { providerSid: string | null }[] }>();
  for (const r of rows) {
    if (!COUNTED_SMS_STATUSES.includes(r.status)) continue;
    if (r.direction === "outbound" && !r.agentId) continue;
    if (r.direction !== "outbound" && r.direction !== "inbound") continue;
    let b = buckets.get(r.orgId);
    if (!b) buckets.set(r.orgId, (b = { out: [], in: [] }));
    (r.direction === "outbound" ? b.out : b.in).push({ providerSid: r.providerSid });
  }
  const out: Record<string, SmsCallCounts> = {};
  for (const [orgId, b] of buckets) out[orgId] = { out: countDistinctSmsCalls(b.out), in: countDistinctSmsCalls(b.in) };
  return out;
}

/** One query for all orgs (or just `orgId` when given): SMS webhook-call
 * counts per org in [start,end] (inclusive). Orgs with no rows are absent
 * from the map. */
export async function getSmsCallCountsByOrg(
  start: Date,
  end: Date,
  orgId?: string,
): Promise<Record<string, SmsCallCounts>> {
  const rows = await prisma.vidaSmsMessage.findMany({
    where: {
      ...(orgId ? { orgId } : {}),
      status: { in: COUNTED_SMS_STATUSES },
      createdAt: { gte: start, lte: end },
      OR: [{ direction: "outbound", agentId: { not: null } }, { direction: "inbound" }],
    },
    select: { orgId: true, direction: true, agentId: true, status: true, providerSid: true },
  });
  return tallySmsCallsByOrg(rows);
}
