import {
  AcctRec,
  CmpRow,
  CurrencyCode,
  InvDoc,
  LedgRow,
  PoolCfg,
} from '@/lib/types/domain';
import { CreditNote } from '@/lib/ledger/credit-notes';
import { sumAccountPeriodLedger } from '@/lib/governance/settlement-reconciler';

export interface AccountSnapshotBundle {
  version: '1.0.0';
  exportedAtIso: string;
  pKey: string;
  account: AcctRec;
  campaigns: CmpRow[];
  pools: PoolCfg[];
  ledgerEntries: LedgRow[];
  invoices: InvDoc[];
  creditNotes: CreditNote[];
  totals: {
    grossBookedMicros: number;
    clawbackTotalMicros: number;
    creditNoteTotalMicros: number;
    openInvoiceCount: number;
    settledInvoiceCount: number;
  };
}

export interface CurrencyRollupRow {
  ccy: CurrencyCode;
  accountCount: number;
  prepaidTotalMicros: number;
  creditLimTotalMicros: number;
  creditUsedTotalMicros: number;
  ivtReserveTotalMicros: number;
}

export function buildAccountSnapshot(params: {
  acct: AcctRec;
  campaigns: CmpRow[];
  pools: PoolCfg[];
  ledger: LedgRow[];
  invoices: InvDoc[];
  creditNotes: CreditNote[];
  pKey: string;
}): AccountSnapshotBundle {
  const { acct, campaigns, pools, ledger, invoices, creditNotes, pKey } = params;

  const acctCmps = campaigns.filter((c) => c.accountId === acct.accountId);
  const acctPools = pools.filter((p) => p.accountId === acct.accountId);
  const acctLedger = ledger.filter(
    (r) => r.accountId === acct.accountId && r.pKey === pKey
  );
  const acctInvs = invoices.filter((i) => i.accountId === acct.accountId);
  const acctNotes = creditNotes.filter((n) => n.accountId === acct.accountId);

  const sums = sumAccountPeriodLedger(acctLedger, acct.accountId, pKey);
  const openInvoiceCount = acctInvs.filter(
    (i) => i.status === 'DRAFT' || i.status === 'ISSUED'
  ).length;
  const settledInvoiceCount = acctInvs.filter((i) => i.status === 'SETTLED').length;

  return {
    version: '1.0.0',
    exportedAtIso: new Date().toISOString(),
    pKey,
    account: { ...acct },
    campaigns: acctCmps.map((c) => ({ ...c, hrWeights: [...c.hrWeights] })),
    pools: acctPools.map((p) => ({ ...p, members: [...p.members] })),
    ledgerEntries: acctLedger.map((r) => ({ ...r })),
    invoices: acctInvs.map((i) => ({ ...i, lines: [...i.lines] })),
    creditNotes: acctNotes.map((n) => ({ ...n })),
    totals: {
      grossBookedMicros: sums.grossBookedMicros,
      clawbackTotalMicros: sums.clawbackTotalMicros,
      creditNoteTotalMicros: sums.creditNoteTotalMicros,
      openInvoiceCount,
      settledInvoiceCount,
    },
  };
}

export function rollupByCurrency(accounts: AcctRec[]): CurrencyRollupRow[] {
  const map = new Map<CurrencyCode, CurrencyRollupRow>();

  for (const a of accounts) {
    let row = map.get(a.currency);
    if (!row) {
      row = {
        ccy: a.currency,
        accountCount: 0,
        prepaidTotalMicros: 0,
        creditLimTotalMicros: 0,
        creditUsedTotalMicros: 0,
        ivtReserveTotalMicros: 0,
      };
      map.set(a.currency, row);
    }

    row.accountCount += 1;
    row.prepaidTotalMicros += a.prepaidMicros;
    row.creditLimTotalMicros += a.creditLimMicros;
    row.creditUsedTotalMicros += a.creditUsedMicros;
    row.ivtReserveTotalMicros += a.ivtResMicros;
  }

  return Array.from(map.values()).sort((x, y) => y.accountCount - x.accountCount);
}

export function filterLedgerByKind(
  rows: LedgRow[],
  accountId: string,
  kinds: LedgRow['kind'][]
): LedgRow[] {
  const kindSet = new Set(kinds);
  return rows.filter((r) => r.accountId === accountId && kindSet.has(r.kind));
}

export function computeNetLedgerDelta(rows: LedgRow[]): number {
  let sum = 0;
  for (const r of rows) {
    sum += r.deltaMicros;
  }
  return sum;
}