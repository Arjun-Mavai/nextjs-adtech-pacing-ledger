import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store/mem-journal';

export async function GET() {
  const st = getStore();
  return NextResponse.json({
    ok: true,
    service: 'nextjs-adtech-pacing-ledger',
    accounts: st.accounts.size,
    campaigns: st.campaigns.size,
    ledgerRows: st.ledger.length,
    ts: new Date().toISOString(),
  });
}