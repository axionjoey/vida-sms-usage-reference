// POST /api/webhooks/vida/sms — PUBLIC bridge receiver Vida's `webhook`
// function calls (docs/plans/vida-sms-bridge.md Inc 2; group texts + MMS
// added in docs/plans/vida-sms-v2-group-mms.md Inc A). No session; a
// per-org bearer token (Authorization: Bearer <token>) is the whole auth
// boundary here (constant-time compare, mirrors lib/daily-metrics.ts
// checkDailyMetricsAuth). Always responds JSON; never echoes creds.

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/db";
import { env, teamBaseUrl } from "@/lib/env";
import { normalizeE164 } from "@/lib/sms/phone";
import { decryptSmsApiKey, decryptSmsBridgeToken, isSmsConfigured } from "@/lib/vida/orgs";
import { sendSms, SmsHttpError, SmsNotConfigured } from "@/lib/sms/axion-client";
import { checkSmsRateLimits, maybeSendCapAlert, claimCapHitAuditWindow, resolveMaxRecipients } from "@/lib/sms/rate-limit";
import { logVidaAudit } from "@/lib/vida/audit";
import { readCappedBody } from "@/lib/http/read-capped-body";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_MESSAGE_LEN = 600;
const MAX_MEDIA_URLS = 3;

type VidaSmsBody = {
  to?: unknown;
  message?: unknown;
  mediaUrls?: unknown;
  agentUserId?: unknown;
  humanUserId?: unknown;
  roomId?: unknown;
  callingNumber?: unknown;
  calledNumber?: unknown;
  convoUUID?: unknown;
  sipCallId?: unknown;
  direction?: unknown;
};

function bearerToken(req: NextRequest): string | null {
  const header = req.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : null;
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Body `to`: a single number, a comma-separated string of numbers, or an
 * array of numbers — normalized + deduped. Returns `null` on any invalid
 * number (caller returns 400 `bad number` — the whole request is rejected,
 * not just the bad entry, since a partial group send has no clean
 * rollback). */
function parseRecipients(raw: unknown): string[] | null {
  const parts = Array.isArray(raw)
    ? raw.map((v) => String(v))
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const normalized = normalizeE164(part.trim());
    if (!normalized) return null;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/** Body `mediaUrls`: a single string or an array of strings. `https://`
 * only (or `http://` in local/dev), host must be TP's own `teamBaseUrl()`
 * or the org's configured `smsAttachmentUrl` host. Returns `null` on any
 * disallowed URL. */
function parseMediaUrls(raw: unknown, allowedHosts: Set<string>): string[] | null {
  if (raw === undefined || raw === null) return [];
  const parts = Array.isArray(raw) ? raw.map((v) => String(v)) : [String(raw)];
  if (parts.length > MAX_MEDIA_URLS) return null;
  const allowInsecure = env().DEPLOYMENT_TIER === "local" || env().DEPLOYMENT_TIER === "dev";
  const out: string[] = [];
  for (const part of parts) {
    let parsed: URL;
    try {
      parsed = new URL(part);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" && !(allowInsecure && parsed.protocol === "http:")) return null;
    if (!allowedHosts.has(parsed.host)) return null;
    out.push(part);
  }
  return out;
}

export async function POST(req: NextRequest) {
  // Reviewer fix (round 1, should-fix #5): `req.text()` buffers the WHOLE
  // body before any length check can run — for a chunked request (no
  // reliable Content-Length) that means an unbounded body is fully read
  // regardless of the cap. `readCappedBody` reads the stream chunk-by-chunk
  // and aborts the moment the running total crosses the cap, so the
  // oversized remainder is never buffered.
  const bodyResult = await readCappedBody(req, MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    const status = bodyResult.reason === "too_large" ? 413 : 400;
    return NextResponse.json({ ok: false, error: bodyResult.reason === "too_large" ? "body too large" : "malformed body" }, { status });
  }
  const raw = bodyResult.text;

  const token = bearerToken(req);
  if (!token) {
    return NextResponse.json({ ok: false, error: "missing bearer token" }, { status: 401 });
  }

  let body: VidaSmsBody;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false, error: "malformed body" }, { status: 400 });
  }

  const agentUserId = typeof body.agentUserId === "number" ? body.agentUserId : Number(body.agentUserId);
  if (!Number.isFinite(agentUserId)) {
    return NextResponse.json({ ok: false, error: "missing agentUserId" }, { status: 401 });
  }

  const agent = await prisma.vidaAgent.findUnique({
    where: { vidaAccountId: agentUserId },
    include: { org: true },
  });
  if (!agent) {
    return NextResponse.json({ ok: false, error: "unknown agent" }, { status: 401 });
  }
  const org = agent.org;
  if (!org.smsBridgeTokenEnc || !constantTimeEqual(token, decryptSmsBridgeToken(org.smsBridgeTokenEnc))) {
    return NextResponse.json({ ok: false, error: "invalid token" }, { status: 401 });
  }
  if (!isSmsConfigured(org)) {
    return NextResponse.json({ ok: false, error: "texting not configured" }, { status: 409 });
  }

  const recipients = parseRecipients(body.to);
  if (!recipients || recipients.length === 0) {
    return NextResponse.json({ ok: false, error: "bad number" }, { status: 400 });
  }

  const maxRecipients = await resolveMaxRecipients(org.smsMaxRecipients);
  if (recipients.length > maxRecipients) {
    return NextResponse.json({ ok: false, error: "too many recipients" }, { status: 400 });
  }

  const allowedHosts = new Set<string>([new URL(teamBaseUrl()).host]);
  if (org.smsAttachmentUrl) {
    try {
      allowedHosts.add(new URL(org.smsAttachmentUrl).host);
    } catch {
      // A malformed stored smsAttachmentUrl just means it never matches —
      // no crash.
    }
  }
  const mediaUrls = parseMediaUrls(body.mediaUrls, allowedHosts);
  if (mediaUrls === null) {
    return NextResponse.json({ ok: false, error: "media url not allowed" }, { status: 400 });
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (message.length < 1 || message.length > MAX_MESSAGE_LEN) {
    return NextResponse.json({ ok: false, error: "message must be 1-600 characters" }, { status: 400 });
  }

  const convoUUID = typeof body.convoUUID === "string" ? body.convoUUID : null;
  const callingNumber = typeof body.callingNumber === "string" ? body.callingNumber : null;
  const roomId = typeof body.roomId === "string" ? body.roomId : null;

  const rateResult = await checkSmsRateLimits({
    orgId: org.id,
    vidaAccountId: agent.vidaAccountId,
    toNumbers: recipients,
    convoUUID,
    orgDailyCapOverride: org.smsDailyCap,
    orgPerMinuteCapOverride: org.smsPerMinuteCap,
  });

  if (!rateResult.allowed) {
    await Promise.all(
      recipients.map((toNumber) =>
        prisma.vidaSmsMessage.create({
          data: {
            orgId: org.id,
            agentId: agent.id,
            vidaAccountId: agent.vidaAccountId,
            toNumber,
            recipients,
            mediaUrls,
            body: message,
            status: "blocked",
            error: rateResult.reason,
            callingNumber,
            convoUUID,
            roomId,
          },
        }),
      ),
    );

    const orgTextsTabUrl = `${env().TEAM_BASE_URL ?? env().PUBLIC_BASE_URL}/team/support/ai-agents/${org.id}`;
    // Cap-alert email and the capHit audit row are deliberately deduped
    // INDEPENDENTLY (reviewer fix 2026-09-22) — the audit must not go
    // missing just because the email's own Redis dedupe check happened to
    // fail; claimCapHitAuditWindow fails open (writes on a Redis error).
    await maybeSendCapAlert({
      scope: rateResult.scope,
      dedupeKey: rateResult.dedupeKey,
      limit: rateResult.limit,
      orgName: org.name,
      agentName: agent.name,
      toNumber: recipients[0],
      message,
      convoUUID,
      orgTextsTabUrl,
    });

    if (rateResult.scope === "orgDay") {
      const shouldWriteAudit = await claimCapHitAuditWindow(rateResult.dedupeKey, new Date());
      if (shouldWriteAudit) {
        await logVidaAudit({
          entityType: "org",
          entityId: org.id,
          action: "org.sms.capHit",
          actorId: "system",
          detail: { limit: rateResult.limit },
        });
      }
    }

    return NextResponse.json({ ok: false, error: rateResult.reason }, { status: 429 });
  }

  try {
    const result = await sendSms({
      creds:
        org.smsApiKeySid && org.smsApiKeyEnc && org.smsAccountSid
          ? { apiKeySid: org.smsApiKeySid, apiKey: decryptSmsApiKey(org.smsApiKeyEnc), accountSid: org.smsAccountSid }
          : null,
      to: recipients,
      from: org.smsFromNumber ?? "",
      body: message,
      mediaUrls,
    });

    await Promise.all(
      recipients.map((toNumber) =>
        prisma.vidaSmsMessage.create({
          data: {
            orgId: org.id,
            agentId: agent.id,
            vidaAccountId: agent.vidaAccountId,
            toNumber,
            recipients,
            mediaUrls,
            groupSid: recipients.length > 1 ? result.sid : null,
            fromNumber: org.smsFromNumber,
            body: message,
            providerSid: result.sid,
            status: result.status,
            callingNumber,
            convoUUID,
            roomId,
          },
        }),
      ),
    );

    return NextResponse.json({ ok: true, status: result.status, sid: result.sid, recipients: recipients.length });
  } catch (err) {
    const errorMessage =
      err instanceof SmsHttpError
        ? err.errorMessage
        : err instanceof SmsNotConfigured
          ? "SMS not configured"
          : "Failed to send text";

    await Promise.all(
      recipients.map((toNumber) =>
        prisma.vidaSmsMessage.create({
          data: {
            orgId: org.id,
            agentId: agent.id,
            vidaAccountId: agent.vidaAccountId,
            toNumber,
            recipients,
            mediaUrls,
            fromNumber: org.smsFromNumber,
            body: message,
            status: "failed",
            error: errorMessage,
            callingNumber,
            convoUUID,
            roomId,
          },
        }),
      ),
    );

    console.error("[webhooks/vida/sms] send failed:", err);
    return NextResponse.json({ ok: false, error: errorMessage }, { status: 502 });
  }
}
