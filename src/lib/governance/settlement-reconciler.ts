import {
  AcctRec,
  CmpRow,
  CurrencyCode,
  InvDoc,
  LedgRow,
} from '@/lib/types/domain';
import { convMicros, getCrossRate } from '@/lib/settlement/fx-invoicer';
import { CreditNote } from '@/lib/ledger/credit-notes';

export interface ReconcileMismatch {
  kind:
    | 'LEDGER_VS_CAMPAIGN_SPEND'
    | 'INVOICE_VS_LEDGER_NET'
    | 'CREDIT_NOTE_OVERFLOW'
    | 'ORPHAN_CAMPAIGN_REF';
  refId: string;
  expectedMicros: number;
  actualMicros: number;
  diffMicros: number;
  message: string;
}

export interface SettlementReconcileReport {
  accountId: string;
  pKey: string;
  ccy: CurrencyCode;
  reconciledAtIso: string;
  matched: boolean;
  grossBookedMicros: number;
  clawbackTotalMicros: number;
  creditNoteTotalMicros: number;
  expectedNetMicros: number;
  invoicedNetMicros: number;
  mismatches: ReconcileMismatch[];
}

export function sumAccountPeriodLedger(
  rows: LedgRow[],
  accountId: string,
  pKey: string
): {
  grossBookedMicros: number;
  clawbackTotalMicros: number;
  creditNoteTotalMicros: number;
  byCampaignGross: Map<string, number>;
} {
  let grossBookedMicros = 0;
  let clawbackTotalMicros = 0;
  let creditNoteTotalMicros = 0;
  const byCampaignGross = new Map<string, number>();

  for (const r of rows) {
    if (r.accountId !== accountId || r.pKey !== pKey) continue;
    const amt = Math.abs(r.deltaMicros);

    if (r.kind === 'IMP_SPEND' || r.kind === 'CLK_SPEND' || r.kind === 'CREDIT_DRAW') {
      grossBookedMicros += amt;
      if (r.campaignId) {
        byCampaignGross.set(
          r.campaignId,
          (byCampaignGross.get(r.campaignId) ?? 0) + amt
        );
      }
    } else if (r.kind === 'IVT_CLAWBACK') {
      clawbackTotalMicros += amt;
    } else if (r.kind === 'MANUAL_CN') {
      creditNoteTotalMicros += amt;
    }
  }

  return {
    grossBookedMicros,
    clawbackTotalMicros,
    creditNoteTotalMicros,
    byCampaignGross,
  };
}

export function reconcileSettlementPeriod(params: {
  acct: AcctRec;
  campaigns: CmpRow[];
  ledger: LedgRow[];
  invoices: InvDoc[];
  creditNotes: CreditNote[];
  pKey: string;
}): SettlementReconcileReport {
  const { acct, campaigns, ledger, invoices, creditNotes, pKey } = params;
  const mismatches: ReconcileMismatch[] = [];

  const acctCmpIds = new Set(
    campaigns.filter((c) => c.accountId === acct.accountId).map((c) => c.campaignId)
  );

  const sums = sumAccountPeriodLedger(ledger, acct.accountId, pKey);

  for (const [cid, ledgGross] of sums.byCampaignGross.entries()) {
    if (!acctCmpIds.has(cid)) {
      mismatches.push({
        kind: 'ORPHAN_CAMPAIGN_REF',
        refId: cid,
        expectedMicros: 0,
        actualMicros: ledgGross,
        diffMicros: ledgGross,
        message: `ledger entries reference unknown campaign ${cid}`,
      });
    }
  }

  const periodInvoices = invoices.filter(
    (inv) =>
      inv.accountId === acct.accountId &&
      inv.pKey === pKey &&
      inv.status !== 'VOID'
  );

  let invoicedNetMicros = 0;
  for (const inv of periodInvoices) {
    const fxToAcct = getCrossRate(inv.ccy, acct.currency, 0);
    const invInAcctCcy = convMicros(inv.dueMicros, fxToAcct, acct.currency);
    invoicedNetMicros += invInAcctCcy;
  }

  const periodNotes = creditNotes.filter(
    (cn) => cn.accountId === acct.accountId && cn.pKey === pKey
  );
  const notesSum = periodNotes.reduce((acc, n) => acc + n.amtMicros, 0);

  if (notesSum > sums.creditNoteTotalMicros) {
    mismatches.push({
      kind: 'CREDIT_NOTE_OVERFLOW',
      refId: pKey,
      expectedMicros: sums.creditNoteTotalMicros,
      actualMicros: notesSum,
      diffMicros: notesSum - sums.creditNoteTotalMicros,
      message: 'credit notes issued exceed ledger MANUAL_CN total',
    });
  }

  const expectedNetMicros = Math.max(
    0,
    sums.grossBookedMicros - sums.clawbackTotalMicros - sums.creditNoteTotalMicros
  );

  if (periodInvoices.length > 0 && invoicedNetMicros !== expectedNetMicros) {
    mismatches.push({
      kind: 'INVOICE_VS_LEDGER_NET',
      refId: periodInvoices.map((x) => x.invoiceId).join(','),
      expectedMicros: expectedNetMicros,
      actualMicros: invoicedNetMicros,
      diffMicros: invoicedNetMicros - expectedNetMicros,
      message: 'invoiced total does not match ledger net after clawbacks and credit notes',
    });
  }

  return {
    accountId: acct.accountId,
    pKey,
    ccy: acct.currency,
    reconciledAtIso: new Date().toISOString(),
    matched: mismatches.length === 0,
    grossBookedMicros: sums.grossBookedMicros,
    clawbackTotalMicros: sums.clawbackTotalMicros,
    creditNoteTotalMicros: sums.creditNoteTotalMicros,
    expectedNetMicros,
    invoicedNetMicros,
    mismatches,
  };
}