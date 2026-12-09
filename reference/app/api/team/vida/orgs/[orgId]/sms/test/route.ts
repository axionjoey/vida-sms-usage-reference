// POST /api/team/vida/orgs/[orgId]/sms/test — "Send test text" button on the
// org's Texting card (docs/plans/vida-sms-bridge.md Inc 1). Same privilege
// as org edit; rate-limited by the org-day cap only (not agent/convo/
// destination-scoped — there's no calling agent here).

import { NextRequest, NextResponse } from "next/server";
import { requireVidaAccess } from "@/lib/vida/guard";
import { getOrg } from "@/lib/vida/orgs";
import { decryptSmsApiKey, isSmsConfigured } from "@/lib/vida/orgs";
import { normalizeE164 } from "@/lib/sms/phone";
import { sendSms, SmsHttpError, SmsNotConfigured } from "@/lib/sms/axion-client";
import { checkOrgDayCap } from "@/lib/sms/rate-limit";
import { prisma } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  const access = await requireVidaAccess();
  if (!access.ok) return NextResponse.json({ error: "Forbidden" }, { status: access.status });

  const { orgId } = await ctx.params;
  const org = await getOrg(orgId);
  if (!org) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (!isSmsConfigured(org)) {
    return NextResponse.json({ error: "SMS is not configured for this organization" }, { status: 409 });
  }

  let body: { to?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const to = normalizeE164(typeof body.to === "string" ? body.to : "");
  if (!to) return NextResponse.json({ error: "Bad phone number" }, { status: 400 });

  const rateResult = await checkOrgDayCap(orgId, org.smsDailyCap);
  if (!rateResult.allowed) {
    return NextResponse.json({ error: rateResult.reason }, { status: 429 });
  }

  try {
    const result = await sendSms({
      creds: {
        apiKeySid: org.smsApiKeySid!,
        apiKey: decryptSmsApiKey(org.smsApiKeyEnc!),
        accountSid: org.smsAccountSid!,
      },
      to,
      from: org.smsFromNumber!,
      body: "This is a test text from Axion's team portal.",
    });

    await prisma.vidaSmsMessage.create({
      data: {
        orgId: org.id,
        agentId: null,
        vidaAccountId: null,
        toNumber: to,
        fromNumber: org.smsFromNumber,
        body: "This is a test text from Axion's team portal.",
        providerSid: result.sid,
        status: result.status,
      },
    });

    return NextResponse.json({ ok: true, status: result.status, sid: result.sid });
  } catch (err) {
    const error =
      err instanceof SmsHttpError ? err.errorMessage : err instanceof SmsNotConfigured ? "SMS not configured" : "Failed to send text";
    return NextResponse.json({ ok: false, error }, { status: 502 });
  }
}
