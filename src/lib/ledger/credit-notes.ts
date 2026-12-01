import {
  AcctRec,
  CurrencyCode,
  InvDoc,
  LedgBucket,
  LedgRow,
} from '@/lib/types/domain';
import { mkEntryId } from '@/lib/ledger/bkt-ledger';

export type CnReason =
  | 'IVT_RETRO_ADJ'
  | 'PACING_OVERSPEND_REBATE'
  | 'SLA_OUTAGE_CREDIT'
  | 'BILLING_DISPUTE_SETTLE';

export interface CreditNote {
  cnId: string;
  invoiceId: string;
  accountId: string;
  pKey: string;
  reason: CnReason;
  amtMicros: number;
  ccy: CurrencyCode;
  appliedBkt: LedgBucket;
  issuedIso: string;
  actor: string;
}

export interface AgingBucketSummary {
  accountId: string;
  asOfIso: string;
  currentMicros: number;
  days30Micros: number;
  days60Micros: number;
  days90PlusMicros: number;
  totalOpenMicros: number;
}

export function issueCreditNote(params: {
  acct: AcctRec;
  inv: InvDoc;
  amtMicros: number;
  reason: CnReason;
  actor: string;
  existingNotes: CreditNote[];
  seq: number;
}): { note: CreditNote; entry: LedgRow; acct: AcctRec } {
  const { acct, inv, amtMicros, reason, actor, existingNotes, seq } = params;

  if (inv.accountId !== acct.accountId) {
    throw new Error('invoice_account_mismatch');
  }
  if (inv.status === 'VOID') {
    throw new Error('cannot_credit_void_invoice');
  }
  if (amtMicros <= 0) {
    throw new Error('credit_note_amount_invalid');
  }

  const prevCredited = existingNotes
    .filter((n) => n.invoiceId === inv.invoiceId)
    .reduce((acc, n) => acc + n.amtMicros, 0);

  if (prevCredited + amtMicros > inv.dueMicros) {
    throw new Error('credit_note_exceeds_invoice_due');
  }

  const nextAcct: AcctRec = { ...acct };
  let appliedBkt: LedgBucket = 'PREPAID';
  let balAfter = 0;

  if (acct.billingMode === 'CREDIT_LINE') {
    appliedBkt = 'CREDIT_LINE';
    nextAcct.creditUsedMicros = Math.max(0, nextAcct.creditUsedMicros - amtMicros);
    balAfter = nextAcct.creditUsedMicros;
  } else {
    appliedBkt = 'PREPAID';
    nextAcct.prepaidMicros += amtMicros;
    balAfter = nextAcct.prepaidMicros;
  }

  const nowIso = new Date().toISOString();
  const cnId = `cn_${inv.pKey}_${seq}`;

  const note: CreditNote = {
    cnId,
    invoiceId: inv.invoiceId,
    accountId: acct.accountId,
    pKey: inv.pKey,
    reason,
    amtMicros,
    ccy: inv.ccy,
    appliedBkt,
    issuedIso: nowIso,
    actor,
  };

  const entry: LedgRow = {
    entryId: mkEntryId('ledg_cn', seq),
    accountId: acct.accountId,
    campaignId: null,
    kind: 'MANUAL_CN',
    bkt: appliedBkt,
    deltaMicros: amtMicros,
    balAfterMicros: balAfter,
    ccy: inv.ccy,
    txRef: cnId,
    pKey: inv.pKey,
    tsIso: nowIso,
    meta: {
      invoiceId: inv.invoiceId,
      reason,
      actor,
    },
  };

  return { note, entry, acct: nextAcct };
}

export function calcAgingBuckets(
  accountId: string,
  invoices: InvDoc[],
  notes: CreditNote[],
  asOfMs: number
): AgingBucketSummary {
  const cnByInv = new Map<string, number>();
  for (const n of notes) {
    if (n.accountId !== accountId) continue;
    cnByInv.set(n.invoiceId, (cnByInv.get(n.invoiceId) ?? 0) + n.amtMicros);
  }

  let currentMicros = 0;
  let days30Micros = 0;
  let days60Micros = 0;
  let days90PlusMicros = 0;

  for (const inv of invoices) {
    if (inv.accountId !== accountId) continue;
    if (inv.status === 'SETTLED' || inv.status === 'VOID') continue;

    const credited = cnByInv.get(inv.invoiceId) ?? 0;
    const openAmt = Math.max(0, inv.dueMicros - credited);
    if (openAmt <= 0) continue;

    const genMs = Date.parse(inv.genIso);
    const ageDays = Math.max(0, Math.floor((asOfMs - genMs) / 86_400_000));

    if (ageDays <= 30) {
      currentMicros += openAmt;
    } else if (ageDays <= 60) {
      days30Micros += openAmt;
    } else if (ageDays <= 90) {
      days60Micros += openAmt;
    } else {
      days90PlusMicros += openAmt;
    }
  }

  return {
    accountId,
    asOfIso: new Date(asOfMs).toISOString(),
    currentMicros,
    days30Micros,
    days60Micros,
    days90PlusMicros,
    totalOpenMicros: currentMicros + days30Micros + days60Micros + days90PlusMicros,
  };
}