import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getStore } from '@/lib/store/mem-journal';
import { runImpGuard } from '@/lib/ingestion/imp-guard';
import { postSpend } from '@/lib/ledger/bkt-ledger';

const impSchema = z.object({
  eventId: z.string().min(1),
  idemKey: z.string(),
  campaignId: z.string().min(1),
  usrHash: z.string().min(1),
  slotId: z.string().min(1),
  priceMicros: z.number().int().positive(),
  ccy: z.enum(['USD', 'EUR', 'GBP', 'INR', 'JPY']),
  tsMs: z.number().int(),
  isClk: z.boolean().default(false),
  tags: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ accountId: string }> }
) {
  const { accountId } = await context.params;
  const st = getStore();
  const acc = st.getAccount(accountId);
  if (!acc) {
    return NextResponse.json({ error: 'account_not_found' }, { status: 404 });
  }

  const rawBody = await req.text();
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'malformed_json' }, { status: 400 });
  }

  const parsed = impSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_imp_payload', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const cmp = st.getCampaign(parsed.data.campaignId);
  if (!cmp || cmp.accountId !== accountId) {
    return NextResponse.json({ error: 'campaign_not_found' }, { status: 404 });
  }

  const sigHeader = req.headers.get('x-adtech-sig');
  const nowMs = Date.now();
  const payload = { ...parsed.data, accountId };

  const guard = runImpGuard({
    payload,
    rawBody,
    sigHeader,
    acct: acc,
    cmp,
    idemMap: st.idemCache,
    freqMap: st.freqHits,
    nowMs,
  });

  if (guard.code === 'IDEM_REPLAY' && guard.cached) {
    return NextResponse.json(guard.cached.responseBody, {
      status: guard.cached.statusCode,
    });
  }

  if (!guard.ok) {
    const statusMap: Record<string, number> = {
      INVALID_SIG: 401,
      BAD_IDEM_KEY: 400,
      IDEM_CONFLICT: 409,
      STALE_TS: 400,
      FLOOR_BREACH: 422,
      FREQ_CAPPED: 429,
      ACCT_INACTIVE: 403,
      CMP_NOT_LIVE: 409,
    };
    return NextResponse.json(
      { error: guard.code },
      { status: statusMap[guard.code] ?? 400 }
    );
  }

  const pKey = new Date(payload.tsMs).toISOString().slice(0, 7);

  try {
    const spend = postSpend(
      acc,
      cmp.campaignId,
      payload.priceMicros,
      payload.isClk,
      payload.eventId,
      pKey,
      st.nextSeq()
    );

    st.putAccount(spend.acct);
    st.addLedgerRow(spend.entry);

    const updatedCmp = {
      ...cmp,
      spentDayMicros: cmp.spentDayMicros + payload.priceMicros,
      spentLifeMicros: cmp.spentLifeMicros + payload.priceMicros,
    };
    st.putCampaign(updatedCmp);

    const pool = st.getPoolForCampaign(updatedCmp);
    if (pool) {
      pool.poolSpentMicros += payload.priceMicros;
    }

    st.recordFreqHit(cmp.campaignId, payload.usrHash, nowMs);

    const respBody = {
      accepted: true,
      entryId: spend.entry.entryId,
      bkt: spend.entry.bkt,
      balAfterMicros: spend.entry.balAfterMicros,
    };

    st.idemCache.set(payload.idemKey, {
      idemKey: payload.idemKey,
      payloadHash: guard.payloadHash ?? '',
      statusCode: 201,
      responseBody: respBody,
      createdMs: nowMs,
    });

    return NextResponse.json(respBody, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'spend_failed';
    return NextResponse.json({ error: msg }, { status: 402 });
  }
}