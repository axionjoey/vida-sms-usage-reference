// POST /api/webhooks/sms/inbound/[orgId]/[token] — PUBLIC. The target of
// the Customer B number's `inbound_message` webhook, configured per-number in
// the customer's SMS-API portal session (docs/plans/vida-sms-v2-group-mms.md
// Inc B item 9). Twilio-shaped form-encoded body (`From`, `To`, `Body`,
// `MessageSid`, `NumMedia`, `MediaUrl{N}`, `MediaContentType{N}`) — JSON
// with the same keys is also accepted. `orgId` selects the org (public,
// cuid); `token` (compared against the org's decrypted
// `smsInboundTokenEnc`) is the actual auth boundary — no per-org decrypt
// fan-out the way the outbound bridge's `agentUserId` lookup does.
//
// ALWAYS responds 200 once past auth — the Axion SMS API retries a non-2xx
// 10x every 60s (see the v2 plan's "Facts"), so ANY failure past that point
// (a DB error, a Vida failure, anything) must never surface as a non-2xx —
// it's recorded on the row instead (reviewer fix, round 1 blocker #1: the
// whole post-auth body is wrapped in one try/catch that always resolves
// 200). Row-write ORDER also matters (blocker #1): the inbound row is
// written FIRST, then `receiveMessage` is called — never the reverse, which
// would let a retried request from the SMS API (our own row write failed,
// so the SMS API sees a false negative and retries) double-forward the
// same text to Vida.

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/db";
import { teamBaseUrl } from "@/lib/env";
import { decryptSmsInboundToken, decryptSmsReplyToken } from "@/lib/vida/orgs";
import { receiveMessage, type ReceiveMessageAttachment } from "@/lib/vida/client";
import { readCappedBody } from "@/lib/http/read-capped-body";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_MEDIA_ITEMS = 10;

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

type InboundFields = {
  from: string;
  to: string;
  body: string;
  messageSid: string;
  mediaUrls: string[];
  mediaContentTypes: string[];
};

function parseInboundBody(raw: string, contentType: string): InboundFields {
  const get = (() => {
    if (contentType.includes("application/json")) {
      let json: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
      } catch {
        json = {};
      }
      return (key: string) => (typeof json[key] === "string" ? (json[key] as string) : "");
    }
    const params = new URLSearchParams(raw);
    return (key: string) => params.get(key) ?? "";
  })();

  // Reviewer fix (round 1, should-fix #6): NumMedia is attacker-controlled
  // — clamp BEFORE looping so a bogus huge value can't spin the loop.
  const numMedia = Math.min(Math.max(Number(get("NumMedia")) || 0, 0), MAX_MEDIA_ITEMS);
  const mediaUrls: string[] = [];
  const mediaContentTypes: string[] = [];
  for (let i = 0; i < numMedia; i++) {
    const url = get(`MediaUrl${i}`);
    if (url) {
      mediaUrls.push(url);
      mediaContentTypes.push(get(`MediaContentType${i}`));
    }
  }
  // Some senders don't set NumMedia accurately — also scan a few more
  // indices regardless, capped at the same ceiling, stopping at the first gap.
  for (let i = numMedia; i < MAX_MEDIA_ITEMS; i++) {
    const url = get(`MediaUrl${i}`);
    if (!url) break;
    mediaUrls.push(url);
    mediaContentTypes.push(get(`MediaContentType${i}`));
  }

  return {
    from: get("From"),
    to: get("To"),
    body: get("Body"),
    messageSid: get("MessageSid"),
    mediaUrls,
    mediaContentTypes,
  };
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ orgId: string; token: string }> }) {
  const { orgId, token } = await ctx.params;

  const bodyResult = await readCappedBody(req, MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    const status = bodyResult.reason === "too_large" ? 413 : 400;
    return NextResponse.json({ ok: false, error: bodyResult.reason === "too_large" ? "body too large" : "malformed body" }, { status });
  }
  const raw = bodyResult.text;

  const org = await prisma.vidaOrg.findUnique({ where: { id: orgId } });
  if (!org) {
    return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
  }

  // Round-3 should-fix #3: the decrypt itself can throw (corrupt/legacy-key
  // ciphertext) — that must read as "invalid token" (401), never bubble up
  // as an unhandled 500.
  try {
    if (!org.smsInboundTokenEnc || !constantTimeEqual(token, decryptSmsInboundToken(org.smsInboundTokenEnc))) {
      return NextResponse.json({ ok: false, error: "invalid token" }, { status: 401 });
    }
  } catch {
    return NextResponse.json({ ok: false, error: "invalid token" }, { status: 401 });
  }

  // Everything past auth ALWAYS resolves 200 — a DB error, a Vida error, a
  // parsing surprise, anything — so the SMS API never sees a non-2xx and
  // enters its 10x/60s retry storm.
  try {
    const contentType = req.headers.get("content-type") ?? "";
    const fields = parseInboundBody(raw, contentType);

    if (fields.messageSid) {
      const existing = await prisma.vidaSmsMessage.findFirst({
        where: { orgId, direction: "inbound", providerSid: fields.messageSid },
        select: { id: true },
      });
      if (existing) {
        return NextResponse.json({ ok: true, duplicate: true });
      }
    }

    let agent: { id: string; vidaAccountId: number } | null = null;
    if (org.smsInboundAgentId) {
      agent = await prisma.vidaAgent.findFirst({
        where: { id: org.smsInboundAgentId, orgId },
        select: { id: true, vidaAccountId: true },
      });
    }

    const baseRowData = {
      orgId,
      agentId: agent?.id ?? null,
      vidaAccountId: agent?.vidaAccountId ?? null,
      direction: "inbound" as const,
      toNumber: fields.to,
      fromNumber: fields.from,
      body: fields.body,
      mediaUrls: fields.mediaUrls,
      providerSid: fields.messageSid || null,
    };

    // Row written FIRST (see file header) — before any call to Vida.
    const row = await prisma.vidaSmsMessage.create({
      data: { ...baseRowData, status: agent ? "received" : "unrouted" },
    });

    if (!agent) {
      return NextResponse.json({ ok: true });
    }
    if (!org.smsReplyTokenEnc) {
      await prisma.vidaSmsMessage.update({
        where: { id: row.id },
        data: { status: "failed", error: "reply token not configured" },
      });
      return NextResponse.json({ ok: true, forwarded: false });
    }

    const attachments: ReceiveMessageAttachment[] = fields.mediaUrls.map((url, i) => ({
      type: (fields.mediaContentTypes[i] ?? "").startsWith("image") ? "image" : "file",
      url,
    }));

    const replyToken = decryptSmsReplyToken(org.smsReplyTokenEnc);
    const outboundMessageWebhookUrl = `${teamBaseUrl()}/api/webhooks/vida/reply/${orgId}/${replyToken}`;

    try {
      await receiveMessage({
        targetAgent: String(agent.vidaAccountId),
        sourceAddress: fields.from,
        message: fields.body || (fields.mediaUrls.length > 0 ? "[image]" : ""),
        attachments: attachments.length > 0 ? attachments : undefined,
        context: fields.from,
        metadata: { orgId, messageSid: fields.messageSid },
        outboundMessageWebhookUrl,
      });
      return NextResponse.json({ ok: true });
    } catch (err) {
      console.error("[webhooks/sms/inbound] receiveMessage failed:", err);
      await prisma.vidaSmsMessage.update({
        where: { id: row.id },
        data: { status: "failed", error: err instanceof Error ? err.message : "receiveMessage failed" },
      });
      return NextResponse.json({ ok: true, forwarded: false });
    }
  } catch (err) {
    console.error("[webhooks/sms/inbound] unexpected failure (still 200 to avoid the retry storm):", err);
    return NextResponse.json({ ok: true, forwarded: false });
  }
}
