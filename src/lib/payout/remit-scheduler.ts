import { CurrencyCode } from '@/lib/types/domain';
import { getCrossRate, convMicros } from '@/lib/settlement/fx-invoicer';

export type PayoutTerms = 'NET_15' | 'NET_30' | 'NET_60';
export type PayoutRail = 'ACH' | 'SEPA' | 'SWIFT' | 'IMPS';

export interface PubPartner {
  partnerId: string;
  handle: string;
  payoutCcy: CurrencyCode;
  terms: PayoutTerms;
  rail: PayoutRail;
  holdbackBps: number;
  minPayoutMicros: number;
  taxWithholdBps: number;
}

export interface PubEarningLine {
  partnerId: string;
  pKey: string;
  grossMicros: number;
  ivtDeductMicros: number;
  srcCcy: CurrencyCode;
  periodEndMs: number;
}

export interface RemitItem {
  remitId: string;
  partnerId: string;
  pKey: string;
  rail: PayoutRail;
  payoutCcy: CurrencyCode;
  grossConvMicros: number;
  ivtConvMicros: number;
  holdbackMicros: number;
  taxMicros: number;
  netPayableMicros: number;
  fxUsed: number;
  dueDateIso: string;
  status: 'SCHEDULED' | 'DEFERRED_MIN' | 'HELD';
}

export interface RemitBatch {
  batchId: string;
  createdIso: string;
  items: RemitItem[];
  scheduledCount: number;
  deferredCount: number;
  totalsByCcy: Record<string, number>;
}

const TERM_DAYS: Record<PayoutTerms, number> = {
  NET_15: 15,
  NET_30: 30,
  NET_60: 60,
};

export function calcDueDateIso(periodEndMs: number, terms: PayoutTerms): string {
  const days = TERM_DAYS[terms] ?? 30;
  const dueMs = periodEndMs + days * 86_400_000;
  return new Date(dueMs).toISOString();
}

export function buildRemitItem(
  partner: PubPartner,
  line: PubEarningLine,
  seq: number
): RemitItem {
  const fxUsed = getCrossRate(line.srcCcy, partner.payoutCcy, 0);
  const grossConvMicros = convMicros(line.grossMicros, fxUsed, partner.payoutCcy);
  const ivtConvMicros = convMicros(line.ivtDeductMicros, fxUsed, partner.payoutCcy);

  const afterIvt = Math.max(0, grossConvMicros - ivtConvMicros);
  const holdbackMicros = Math.floor((afterIvt * partner.holdbackBps) / 10_000);
  const taxable = afterIvt - holdbackMicros;
  const taxMicros = Math.floor((taxable * partner.taxWithholdBps) / 10_000);
  const netPayableMicros = Math.max(0, taxable - taxMicros);

  const status: RemitItem['status'] =
    netPayableMicros === 0
      ? 'HELD'
      : netPayableMicros < partner.minPayoutMicros
        ? 'DEFERRED_MIN'
        : 'SCHEDULED';

  return {
    remitId: `rmt_${partner.partnerId}_${line.pKey}_${seq}`,
    partnerId: partner.partnerId,
    pKey: line.pKey,
    rail: partner.rail,
    payoutCcy: partner.payoutCcy,
    grossConvMicros,
    ivtConvMicros,
    holdbackMicros,
    taxMicros,
    netPayableMicros,
    fxUsed,
    dueDateIso: calcDueDateIso(line.periodEndMs, partner.terms),
    status,
  };
}

export function scheduleRemitBatch(
  partners: PubPartner[],
  lines: PubEarningLine[],
  batchSeq: number
): RemitBatch {
  const pMap = new Map<string, PubPartner>();
  for (const p of partners) pMap.set(p.partnerId, p);

  const items: RemitItem[] = [];
  const totalsByCcy: Record<string, number> = {};
  let scheduledCount = 0;
  let deferredCount = 0;
  let idx = 1;

  for (const l of lines) {
    const partner = pMap.get(l.partnerId);
    if (!partner) continue;

    const item = buildRemitItem(partner, l, idx++);
    items.push(item);

    if (item.status === 'SCHEDULED') {
      scheduledCount += 1;
      totalsByCcy[item.payoutCcy] =
        (totalsByCcy[item.payoutCcy] ?? 0) + item.netPayableMicros;
    } else if (item.status === 'DEFERRED_MIN') {
      deferredCount += 1;
    }
  }

  return {
    batchId: `batch_rmt_${batchSeq}`,
    createdIso: new Date().toISOString(),
    items,
    scheduledCount,
    deferredCount,
    totalsByCcy,
  };
}