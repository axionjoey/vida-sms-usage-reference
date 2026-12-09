// Per-agent SMS/MMS counting for Vida AI agents — zero-dependency reference
// implementation. Input = rows shaped like the Team Portal `VidaSmsMessage`
// table (see reference/prisma/VidaSmsMessage.prisma). Rules: docs/02-counting-rules.md.

/** Only these statuses count. Everything else (blocked, failed, pending,
 * unrouted) means nothing was sent / nothing reached an agent. */
export const COUNTED_STATUSES = ["sent", "queued", "received"];

/** Rules 1-3: does this row take part in counting at all? */
export function isCountedRow(row) {
  if (!COUNTED_STATUSES.includes(row.status)) return false;
  if (row.direction !== "outbound" && row.direction !== "inbound") return false;
  // Staff "Send test text" rows and unrouted inbound rows have no agent.
  if (row.agentId == null || row.vidaAccountId == null) return false;
  return true;
}

/** Rule 4: one webhook call = one unit. A group text writes one row per
 * recipient, all sharing a `providerSid`; a row without a sid is its own call. */
export function callKey(row) {
  return row.providerSid ? `sid:${row.providerSid}` : `row:${row.id}`;
}

/** Rule 5: a call is MMS when it carried at least one media URL. */
export function hasMedia(row) {
  return Array.isArray(row.mediaUrls) && row.mediaUrls.length > 0;
}

/**
 * @param rows   VidaSmsMessage-shaped rows
 * @param range  optional { start, end } — ISO strings or Dates, INCLUSIVE on both ends, compared to `createdAt`
 * @returns      [{ orgId, vidaAccountId, smsOut, mmsOut, smsIn, mmsIn }] sorted by orgId, vidaAccountId.
 *               Agents with nothing counted are absent.
 */
export function countByAgent(rows, range = {}) {
  const start = range.start != null ? new Date(range.start).getTime() : -Infinity;
  const end = range.end != null ? new Date(range.end).getTime() : Infinity;

  // agent key -> direction -> call key -> isMms
  const agents = new Map();
  for (const row of rows) {
    if (!isCountedRow(row)) continue;
    const at = new Date(row.createdAt).getTime();
    if (!(at >= start && at <= end)) continue;

    const agentKey = `${row.orgId}\u0000${row.vidaAccountId}`;
    let agent = agents.get(agentKey);
    if (!agent) {
      agent = { orgId: row.orgId, vidaAccountId: row.vidaAccountId, outbound: new Map(), inbound: new Map() };
      agents.set(agentKey, agent);
    }
    const calls = agent[row.direction];
    const key = callKey(row);
    calls.set(key, Boolean(calls.get(key)) || hasMedia(row));
  }

  const tally = (calls) => {
    let sms = 0;
    let mms = 0;
    for (const isMms of calls.values()) isMms ? (mms += 1) : (sms += 1);
    return { sms, mms };
  };

  return [...agents.values()]
    .map((a) => {
      const out = tally(a.outbound);
      const inb = tally(a.inbound);
      return {
        orgId: a.orgId,
        vidaAccountId: a.vidaAccountId,
        smsOut: out.sms,
        mmsOut: out.mms,
        smsIn: inb.sms,
        mmsIn: inb.mms,
      };
    })
    .sort((x, y) => x.orgId.localeCompare(y.orgId) || x.vidaAccountId - y.vidaAccountId);
}
