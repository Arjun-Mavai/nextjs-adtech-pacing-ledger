import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getStore } from '@/lib/store/mem-journal';
import { buildPeriodInvoice } from '@/lib/settlement/fx-invoicer';

const invReqSchema = z.object({
  pKey: z.string().regex(/^\d{4}-\d{2}$/),
  targetCcy: z.enum(['USD', 'EUR', 'GBP', 'INR', 'JPY']).optional(),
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
  const parsed = invReqSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_invoice_req', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const doc = buildPeriodInvoice({
    acct: acc,
    pKey: parsed.data.pKey,
    rows: st.ledger,
    targetCcy: parsed.data.targetCcy,
    seq: st.nextSeq(),
  });

  st.saveInvoice(doc);
  return NextResponse.json({ invoice: doc }, { status: 201 });
}