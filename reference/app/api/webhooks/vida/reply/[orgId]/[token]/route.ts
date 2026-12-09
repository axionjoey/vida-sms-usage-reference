// POST /api/webhooks/vida/reply/[orgId]/[token] — PUBLIC. Vida's
// `outboundMessageWebhookUrl` target for an agent's reply to an inbound
// text (docs/plans/vida-sms-v2-group-mms.md Inc B item 10) — set per-call
// by the inbound route above, using a token SEPARATE from the inbound
// route's own token (round-1 decision B: `smsReplyTokenEnc`, checked here;
// the inbound token never authorizes this route). Unsigned per Vida
// (docs/output/vida-sms-bridge-poc-2026-09-22.md), so the URL's own
// `[orgId]/[token]` path segments ARE the auth boundary.
//
// Dedupe is CLAIM-FIRST (reviewer fix, round 1 blocker #2): the outbound
// row is created (status "pending", `vidaMessageUuid` = the reply's `uuid`)
// BEFORE the rate check and the send, so two concurrent retries of the same
// Vida reply race on the DB's unique constraint rather than both sending —
// the loser's `create` throws a Prisma P2002, which is caught and answered
// as `{ok:true, duplicate:true}` without ever calling sendSms. The winner
// then `update`s that same row to blocked/sent/failed.
//
// Everything from the agent lookup onward (round-3 should-fix #1) is
// wrapped in ONE outer try/catch that always resolves 200 — a DB hiccup
// here must never surface as a 500 (Vida has no documented retry policy on
// a non-2xx, but there is no reason to ever 500 a webhook receiver either).
// The one nuance: once `sendSms` has actually succeeded, a FAILURE to write
// the "sent" update must NOT relabel the row "failed" (the text really did
// go out) — it's logged and swallowed, tracked via the local `sent` flag,
// never re-attempted as a second "failed" update.
//
// Vida ignores the response body/status beyond "did it 2xx" (no documented
// retry policy here, unlike the SMS API's inbound webhook) — still always
// responds JSON.

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/db";
import { normalizeE164 } from "@/lib/sms/phone";
import { decryptSmsApiKey, decryptSmsReplyToken, isSmsConfigured } from "@/lib/vida/orgs";
import { sendSms, SmsHttpError, SmsNotConfigured } from "@/lib/sms/axion-client";
import { checkSmsRateLimits } from "@/lib/sms/rate-limit";
import { readCappedBody } from "@/lib/http/read-capped-body";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_MEDIA_URLS = 3;

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Prisma's unique-constraint-violation error code — used here to detect a
 * concurrent duplicate `create` on `vidaMessageUuid` (see file header). */
function isUniqueConstraintError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "P2002");
}

type ReplyBody = {
  from?: unknown;
  toUser?: unknown;
  message?: unknown;
  roomId?: unknown;
  status?: unknown;
  source?: unknown;
  uuid?: unknown;
  attachments?: unknown;
  metadata?: { orgId?: unknown } | null;
};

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
    if (!org.smsReplyTokenEnc || !constantTimeEqual(token, decryptSmsReplyToken(org.smsReplyTokenEnc))) {
      return NextResponse.json({ ok: false, error: "invalid token" }, { status: 401 });
    }
  } catch {
    return NextResponse.json({ ok: false, error: "invalid token" }, { status: 401 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false, error: "malformed body" }, { status: 400 });
  }
  if (typeof parsed !== "object" || parsed === null) {
    return NextResponse.json({ ok: false, error: "malformed body" }, { status: 400 });
  }
  const body = parsed as ReplyBody;

  if (!body.metadata || typeof body.metadata !== "object" || body.metadata.orgId !== orgId) {
    return NextResponse.json({ ok: false, error: "orgId mismatch" }, { status: 401 });
  }

  if (body.source !== "sms" || body.status !== "success") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const toUserRaw = typeof body.toUser === "string" ? body.toUser : String(body.toUser ?? "");
  const to = normalizeE164(toUserRaw);
  if (!to) {
    return NextResponse.json({ ok: false, error: "bad number" }, { status: 400 });
  }

  const message = typeof body.message === "string" ? body.message : "";
  const roomId = typeof body.roomId === "string" ? body.roomId : null;
  const uuid = typeof body.uuid === "string" ? body.uuid : null;

  const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
  const mediaUrls = rawAttachments
    .map((a) => (a && typeof a === "object" && "url" in a ? String((a as { url: unknown }).url) : ""))
    .filter((url) => {
      if (!url) return false;
      try {
        return new URL(url).protocol === "https:";
      } catch {
        return false;
      }
    })
    .slice(0, MAX_MEDIA_URLS);

  // Round-3 should-fix #1: agent lookup through the send + every row update
  // is one outer try/catch — any unexpected failure (a DB hiccup on the
  // agent lookup, checkSmsRateLimits throwing, an update failing) resolves
  // 200 rather than a 500.
  try {
    const fromAccountId = typeof body.from === "number" ? body.from : Number(body.from);
    const agent = Number.isFinite(fromAccountId)
      ? await prisma.vidaAgent.findFirst({ where: { orgId, vidaAccountId: fromAccountId } })
      : null;
    if (!agent) {
      console.error(`[webhooks/vida/reply] no agent for org ${orgId} vidaAccountId=${String(body.from)}`);
      return NextResponse.json({ ok: true, ignored: true });
    }

    // Claim-first (see file header): write the row BEFORE the rate check
    // and send. A concurrent duplicate (same `uuid`) loses the unique-
    // constraint race here and is answered without ever calling sendSms.
    let row: { id: string };
    try {
      row = await prisma.vidaSmsMessage.create({
        data: {
          orgId: org.id,
          agentId: agent.id,
          vidaAccountId: agent.vidaAccountId,
          direction: "outbound",
          toNumber: to,
          fromNumber: org.smsFromNumber,
          body: message,
          mediaUrls,
          roomId,
          vidaMessageUuid: uuid,
          status: "pending",
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return NextResponse.json({ ok: true, duplicate: true });
      }
      console.error("[webhooks/vida/reply] row create failed:", err);
      return NextResponse.json({ ok: true, forwarded: false });
    }

    if (!isSmsConfigured(org)) {
      await prisma.vidaSmsMessage.update({
        where: { id: row.id },
        data: { status: "failed", error: "texting not configured" },
      });
      return NextResponse.json({ ok: true, forwarded: false });
    }

    // Reply-path caps (round-1 orchestrator decision A): agent-per-minute +
    // org-per-day as usual, but the call-scoped "convo" cap and the
    // per-destination-per-hour cap are REPLACED by a rolling per-thread cap
    // (roomId) — a normal back-and-forth would otherwise 429 after a
    // handful of replies.
    const rateResult = await checkSmsRateLimits({
      orgId: org.id,
      vidaAccountId: agent.vidaAccountId,
      toNumbers: [to],
      threadRoomId: roomId,
      orgDailyCapOverride: org.smsDailyCap,
      orgPerMinuteCapOverride: org.smsPerMinuteCap,
    });

    if (!rateResult.allowed) {
      await prisma.vidaSmsMessage.update({
        where: { id: row.id },
        data: { status: "blocked", error: rateResult.reason },
      });
      return NextResponse.json({ ok: false, error: rateResult.reason }, { status: 429 });
    }

    let result: { sid: string; status: string };
    try {
      result = await sendSms({
        creds:
          org.smsApiKeySid && org.smsApiKeyEnc && org.smsAccountSid
            ? { apiKeySid: org.smsApiKeySid, apiKey: decryptSmsApiKey(org.smsApiKeyEnc), accountSid: org.smsAccountSid }
            : null,
        to,
        from: org.smsFromNumber ?? "",
        body: message,
        mediaUrls,
      });
    } catch (err) {
      const errorMessage =
        err instanceof SmsHttpError
          ? err.errorMessage
          : err instanceof SmsNotConfigured
            ? "SMS not configured"
            : "Failed to send text";

      await prisma.vidaSmsMessage.update({
        where: { id: row.id },
        data: { status: "failed", error: errorMessage },
      });

      console.error("[webhooks/vida/reply] send failed:", err);
      return NextResponse.json({ ok: true, forwarded: false });
    }

    // The text WAS sent — a failure writing this update must never relabel
    // the row "failed" (round-3 should-fix #1). Log and swallow.
    try {
      await prisma.vidaSmsMessage.update({
        where: { id: row.id },
        data: { providerSid: result.sid, status: result.status },
      });
    } catch (updateErr) {
      console.error(
        "[webhooks/vida/reply] the text sent successfully but recording the row update failed (not relabeling failed):",
        updateErr,
      );
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[webhooks/vida/reply] unexpected failure post-auth (still 200):", err);
    return NextResponse.json({ ok: true, forwarded: false });
  }
}
