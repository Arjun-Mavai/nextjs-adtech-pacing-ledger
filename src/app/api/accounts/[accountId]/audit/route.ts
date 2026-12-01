import { NextRequest, NextResponse } from 'next/server';
import { getStore } from '@/lib/store/mem-journal';
import { auditAccountPeriod } from '@/lib/reconciliation/audit-runner';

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

  const pKey = req.nextUrl.searchParams.get('pKey') ?? new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(pKey)) {
    return NextResponse.json({ error: 'invalid_pKey' }, { status: 400 });
  }

  const report = auditAccountPeriod({
    acct: acc,
    campaigns: st.listAccountCampaigns(accountId),
    pools: Array.from(st.pools.values()),
    ledger: st.ledger,
    pKey,
  });

  return NextResponse.json({ report });
}
