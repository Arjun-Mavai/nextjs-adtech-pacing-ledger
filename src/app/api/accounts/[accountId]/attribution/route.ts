import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getStore } from '@/lib/store/mem-journal';
import { buildCmpAttrRollup, DEF_ATTR_CFG } from '@/lib/attribution/touch-engine';

const attrReqSchema = z.object({
  model: z.enum(['LAST_TOUCH', 'FIRST_TOUCH', 'LINEAR', 'TIME_DECAY', 'U_SHAPED']),
  touches: z.array(
    z.object({
      touchId: z.string().min(1),
      campaignId: z.string().min(1),
      usrHash: z.string().min(1),
      kind: z.enum(['IMP', 'CLK']),
      tsMs: z.number().int(),
      costMicros: z.number().int().nonnegative(),
      slotId: z.string().min(1),
    })
  ),
  conversions: z.array(
    z.object({
      convId: z.string().min(1),
      usrHash: z.string().min(1),
      tsMs: z.number().int(),
      revMicros: z.number().int().nonnegative(),
      ccy: z.enum(['USD', 'EUR', 'GBP', 'INR', 'JPY']),
      orderRef: z.string().min(1),
    })
  ),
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
  const parsed = attrReqSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_attr_payload', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const touches = parsed.data.touches.map((t) => ({ ...t, accountId }));
  const convs = parsed.data.conversions.map((c) => ({ ...c, accountId }));
  const rollup = buildCmpAttrRollup(convs, touches, parsed.data.model, DEF_ATTR_CFG);

  return NextResponse.json({ accountId, model: parsed.data.model, rollup });
}