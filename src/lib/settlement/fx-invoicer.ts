import {
  AcctRec,
  CurrencyCode,
  InvDoc,
  InvLine,
  LedgRow,
} from '@/lib/types/domain';
import { FX_USD_BASE } from '@/lib/config/seed-data';

export function getCrossRate(
  src: CurrencyCode,
  dst: CurrencyCode,
  marginBps = 0
): number {
  if (src === dst) return 1.0;
  const srcPerUsd = FX_USD_BASE[src];
  const dstPerUsd = FX_USD_BASE[dst];
  if (!srcPerUsd || !dstPerUsd) {
    throw new Error(`unsupported_fx_pair_${src}_${dst}`);
  }
  const mid = dstPerUsd / srcPerUsd;
  const spread = 1 + marginBps / 10_000;
  return Number((mid * spread).toFixed(6));
}

export function convMicros(
  amtMicros: number,
  fxRate: number,
  dstCcy: CurrencyCode
): number {
  const raw = amtMicros * fxRate;
  if (dstCcy === 'JPY') {
    return Math.round(raw / 1_000_000) * 1_000_000;
  }
  return Math.round(raw);
}

export function buildPeriodInvoice(params: {
  acct: AcctRec;
  pKey: string;
  rows: LedgRow[];
  targetCcy?: CurrencyCode;
  seq: number;
}): InvDoc {
  const { acct, pKey, rows, seq } = params;
  const dstCcy = params.targetCcy ?? acct.currency;

  const grouped = new Map<
    string,
    { gross: number; ivt: number; srcCcy: CurrencyCode }
  >();

  for (const r of rows) {
    if (r.accountId !== acct.accountId || r.pKey !== pKey) continue;
    const cid = r.campaignId ?? 'general';
    const cur = grouped.get(cid) ?? { gross: 0, ivt: 0, srcCcy: r.ccy };

    if (r.kind === 'IMP_SPEND' || r.kind === 'CLK_SPEND' || r.kind === 'CREDIT_DRAW') {
      cur.gross += Math.abs(r.deltaMicros);
    } else if (r.kind === 'IVT_CLAWBACK' || r.kind === 'MANUAL_CN') {
      cur.ivt += Math.abs(r.deltaMicros);
    }
    grouped.set(cid, cur);
  }

  const lines: InvLine[] = [];
  let subMicros = 0;
  let ivtTotalMicros = 0;
  let sumConvertedLines = 0;
  let rawNetTotal = 0;
  let lineIdx = 1;

  for (const [cid, agg] of grouped.entries()) {
    const netMicros = agg.gross - agg.ivt;
    const fxUsed = getCrossRate(agg.srcCcy, dstCcy, acct.fxMarginBps);
    const convNetMicros = convMicros(netMicros, fxUsed, dstCcy);

    lines.push({
      lineId: `ln_${pKey}_${lineIdx++}`,
      campaignId: cid,
      grossMicros: agg.gross,
      ivtMicros: agg.ivt,
      netMicros,
      srcCcy: agg.srcCcy,
      dstCcy,
      fxUsed,
      convNetMicros,
    });

    subMicros += agg.gross;
    ivtTotalMicros += agg.ivt;
    sumConvertedLines += convNetMicros;
    rawNetTotal += netMicros;
  }

  const bulkFx = getCrossRate(acct.currency, dstCcy, acct.fxMarginBps);
  const bulkConverted = convMicros(rawNetTotal, bulkFx, dstCcy);
  const fxDiffMicros = sumConvertedLines - bulkConverted;

  return {
    invoiceId: `inv_${acct.accountId}_${pKey}_${seq}`,
    accountId: acct.accountId,
    pKey,
    ccy: dstCcy,
    lines,
    subMicros,
    ivtTotalMicros,
    fxDiffMicros,
    dueMicros: Math.max(0, sumConvertedLines),
    status: 'ISSUED',
    genIso: new Date().toISOString(),
  };
}