import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getStore } from '@/lib/store/mem-journal';
import { applyClawback } from '@/lib/ledger/bkt-ledger';

const clawSchema = z.object({
  clawbackId: z.string().min(4),
  campaignId: z.string().min(1),
  pKey: z.string().regex(/^\d{4}-\d{2}$/),
  evIds: z.array(z.string().min(1)).min(1),
  clawAmtMicros: z.number().int().positive(),
  code: z.enum([
    'SIVT_BOT_CLUSTER',
    'GIVT_DC_IP',
    'DUP_BEACON',
    'STALE_CLK',
    'SPOOF_BUNDLE',
  ]),
  srcBucket: z
    .enum(['PREPAID', 'CREDIT_LINE', 'ESCROW_HOLD', 'IVT_RESERVE'])
    .optional(),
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

  const body = await req.json().catch(() => null);
  const parsed = clawSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_clawback_payload', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const cmp = st.getCampaign(parsed.data.campaignId);
  if (!cmp || cmp.accountId !== accountId) {
    return NextResponse.json({ error: 'campaign_not_found' }, { status: 404 });
  }

  try {
    const res = applyClawback(
      acc,
      {
        clawbackId: parsed.data.clawbackId,
        accountId,
        campaignId: parsed.data.campaignId,
        pKey: parsed.data.pKey,
        evIds: parsed.data.evIds,
        clawAmtMicros: parsed.data.clawAmtMicros,
        code: parsed.data.code,
        srcBucket: parsed.data.srcBucket,
        issuedIso: new Date().toISOString(),
      },
      st.ledger,
      st.nextSeq()
    );

    st.putAccount(res.acct);
    st.addLedgerRow(res.entry);

    return NextResponse.json(
      {
        entry: res.entry,
        bucketHit: res.bucketHit,
        prepaidMicros: res.acct.prepaidMicros,
        creditUsedMicros: res.acct.creditUsedMicros,
      },
      { status: 201 }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'clawback_failed';
    const status = msg === 'duplicate_clawback_ref' ? 409 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}