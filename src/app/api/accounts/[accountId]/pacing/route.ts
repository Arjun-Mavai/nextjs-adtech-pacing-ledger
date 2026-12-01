import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getStore } from '@/lib/store/mem-journal';
import { calcSlot, reconcileCapDelta } from '@/lib/pacing/slot-calc';

const capPatchSchema = z.object({
  campaignId: z.string().min(1),
  newDailyMicros: z.number().int(),
  newLifeMicros: z.number().int().optional(),
  actor: z.string().min(1).default('ops_api'),
  note: z.string().default('mid_day_update'),
});

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ accountId: string }> }
) {
  const { accountId } = await context.params;
  const st = getStore();
  const acc = st.getAccount(accountId);
  if (!acc) {
    return NextResponse.json({ error: 'account_not_found' }, { status: 404 });
  }

  const cmpId = req.nextUrl.searchParams.get('campaignId');
  const nowParam = req.nextUrl.searchParams.get('nowMs');
  const nowMs = nowParam ? Number(nowParam) : Date.now();
  if (!Number.isFinite(nowMs)) {
    return NextResponse.json({ error: 'invalid_nowMs' }, { status: 400 });
  }

  if (cmpId) {
    const fl = st.getCampaign(cmpId);
    if (!fl || fl.accountId !== accountId) {
      return NextResponse.json({ error: 'campaign_not_found' }, { status: 404 });
    }
    const pl = st.getPoolForCampaign(fl);
    const snap = calcSlot(fl, acc, nowMs, pl);
    return NextResponse.json({ snapshot: snap });
  }

  const list = st.listAccountCampaigns(accountId).map((fl) => {
    const pl = st.getPoolForCampaign(fl);
    return calcSlot(fl, acc, nowMs, pl);
  });

  return NextResponse.json({ accountId, snapshots: list });
}

export async function PATCH(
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
  const parsed = capPatchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_payload', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const fl = st.getCampaign(parsed.data.campaignId);
  if (!fl || fl.accountId !== accountId) {
    return NextResponse.json({ error: 'campaign_not_found' }, { status: 404 });
  }

  try {
    const nowMs = Date.now();
    const res = reconcileCapDelta(fl, {
      campaignId: fl.campaignId,
      accountId,
      newDailyMicros: parsed.data.newDailyMicros,
      newLifeMicros: parsed.data.newLifeMicros,
      actor: parsed.data.actor,
      note: parsed.data.note,
      effMs: nowMs,
    });
    st.putCampaign(res.next);
    const pl = st.getPoolForCampaign(res.next);
    const snap = calcSlot(res.next, acc, nowMs, pl);

    return NextResponse.json({
      campaign: res.next,
      deltaMicros: res.deltaMicros,
      stateChanged: res.flipped,
      snapshot: snap,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'cap_update_failed';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}