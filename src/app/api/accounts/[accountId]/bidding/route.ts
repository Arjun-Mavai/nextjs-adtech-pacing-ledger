import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getStore } from '@/lib/store/mem-journal';
import { calcSlot } from '@/lib/pacing/slot-calc';
import { evaluateBid } from '@/lib/bidding/shade-optimizer';

const bidSchema = z.object({
  reqId: z.string().min(1),
  campaignId: z.string().min(1),
  estCtr: z.number().positive(),
  estCvr: z.number().positive(),
  targetCpaMicros: z.number().int().positive(),
  floorMicros: z.number().int().nonnegative(),
  ssp: z.object({
    sspId: z.string().min(1),
    auctionType: z.enum(['FIRST_PRICE', 'SECOND_PRICE']),
    takeRateBps: z.number().int().nonnegative(),
    histWinRate: z.number().min(0).max(1),
    avgClearRatio: z.number().min(0).max(1),
    minBidMicros: z.number().int().nonnegative(),
  }),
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
  const parsed = bidSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_bid_req', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const fl = st.getCampaign(parsed.data.campaignId);
  if (!fl || fl.accountId !== accountId) {
    return NextResponse.json({ error: 'campaign_not_found' }, { status: 404 });
  }

  const pl = st.getPoolForCampaign(fl);
  const slot = calcSlot(fl, acc, Date.now(), pl);
  const decision = evaluateBid({
    reqId: parsed.data.reqId,
    ssp: parsed.data.ssp,
    cmp: fl,
    slot,
    estCtr: parsed.data.estCtr,
    estCvr: parsed.data.estCvr,
    targetCpaMicros: parsed.data.targetCpaMicros,
    floorMicros: parsed.data.floorMicros,
  });

  return NextResponse.json({ decision, slot });
}