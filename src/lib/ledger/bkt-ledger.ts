import {
  AcctRec,
  ClawReq,
  LedgBucket,
  LedgRow,
} from '@/lib/types/domain';

export interface SpendRes {
  entry: LedgRow;
  acct: AcctRec;
}

export interface ClawRes {
  entry: LedgRow;
  acct: AcctRec;
  bucketHit: LedgBucket;
}

export function mkEntryId(prefix: string, seq: number): string {
  return `${prefix}_${Date.now()}_${seq}`;
}

export function pickFundingBkt(acc: AcctRec, amt: number): LedgBucket {
  if (acc.billingMode === 'PREPAID') {
    if (acc.prepaidMicros < amt) {
      throw new Error('insufficient_prepaid_balance');
    }
    return 'PREPAID';
  }

  if (acc.billingMode === 'CREDIT_LINE') {
    const avail = acc.creditLimMicros - acc.creditUsedMicros;
    if (avail < amt) {
      throw new Error('credit_limit_exceeded');
    }
    return 'CREDIT_LINE';
  }

  if (acc.prepaidMicros >= amt) {
    return 'PREPAID';
  }

  const avail = acc.creditLimMicros - acc.creditUsedMicros;
  if (avail >= amt) {
    return 'CREDIT_LINE';
  }

  throw new Error('insufficient_hybrid_funds');
}

export function postSpend(
  acc: AcctRec,
  campaignId: string,
  amtMicros: number,
  isClk: boolean,
  txRef: string,
  pKey: string,
  seq: number
): SpendRes {
  if (amtMicros <= 0) {
    throw new Error('spend_amount_must_be_positive');
  }
  if (acc.status === 'SUSPENDED' || acc.status === 'CLOSED') {
    throw new Error(`account_blocked_${acc.status}`);
  }

  const bkt = pickFundingBkt(acc, amtMicros);
  const nextAcct: AcctRec = { ...acc };
  let balAfter = 0;

  if (bkt === 'PREPAID') {
    nextAcct.prepaidMicros -= amtMicros;
    balAfter = nextAcct.prepaidMicros;
  } else {
    nextAcct.creditUsedMicros += amtMicros;
    balAfter = nextAcct.creditUsedMicros;
  }

  const entry: LedgRow = {
    entryId: mkEntryId('ledg_sp', seq),
    accountId: acc.accountId,
    campaignId,
    kind: isClk ? 'CLK_SPEND' : 'IMP_SPEND',
    bkt,
    deltaMicros: -amtMicros,
    balAfterMicros: balAfter,
    ccy: acc.currency,
    txRef,
    pKey,
    tsIso: new Date().toISOString(),
  };

  return { entry, acct: nextAcct };
}

export function sumBookedSpend(
  rows: LedgRow[],
  accountId: string,
  campaignId: string,
  pKey: string
): number {
  let total = 0;
  for (const r of rows) {
    if (
      r.accountId === accountId &&
      r.campaignId === campaignId &&
      r.pKey === pKey &&
      (r.kind === 'IMP_SPEND' || r.kind === 'CLK_SPEND' || r.kind === 'CREDIT_DRAW')
    ) {
      total += Math.abs(r.deltaMicros);
    }
  }
  return total;
}

export function applyClawback(
  acc: AcctRec,
  req: ClawReq,
  existingRows: LedgRow[],
  seq: number
): ClawRes {
  if (req.clawAmtMicros <= 0) {
    throw new Error('clawback_amount_invalid');
  }

  const dup = existingRows.find(
    (r) => r.kind === 'IVT_CLAWBACK' && r.txRef === req.clawbackId
  );
  if (dup) {
    throw new Error('duplicate_clawback_ref');
  }

  const targetBkt: LedgBucket = req.srcBucket ?? 'PREPAID';
  const nextAcct: AcctRec = { ...acc };
  let balAfter = 0;

  if (targetBkt === 'PREPAID') {
    nextAcct.prepaidMicros += req.clawAmtMicros;
    balAfter = nextAcct.prepaidMicros;
  } else if (targetBkt === 'CREDIT_LINE') {
    nextAcct.creditUsedMicros = Math.max(0, nextAcct.creditUsedMicros - req.clawAmtMicros);
    balAfter = nextAcct.creditUsedMicros;
  } else if (targetBkt === 'IVT_RESERVE') {
    nextAcct.ivtResMicros += req.clawAmtMicros;
    balAfter = nextAcct.ivtResMicros;
  } else {
    nextAcct.prepaidMicros += req.clawAmtMicros;
    balAfter = nextAcct.prepaidMicros;
  }

  const entry: LedgRow = {
    entryId: mkEntryId('ledg_cb', seq),
    accountId: acc.accountId,
    campaignId: req.campaignId,
    kind: 'IVT_CLAWBACK',
    bkt: targetBkt,
    deltaMicros: req.clawAmtMicros,
    balAfterMicros: balAfter,
    ccy: acc.currency,
    txRef: req.clawbackId,
    pKey: req.pKey,
    tsIso: req.issuedIso,
    meta: {
      reason: req.code,
      evCount: req.evIds.length,
    },
  };

  return { entry, acct: nextAcct, bucketHit: targetBkt };
}

export function periodSummary(
  rows: LedgRow[],
  accountId: string,
  pKey: string
): {
  grossSpendMicros: number;
  ivtCreditMicros: number;
  netSpendMicros: number;
  byCampaign: Record<string, { gross: number; ivt: number; net: number }>;
} {
  let grossSpendMicros = 0;
  let ivtCreditMicros = 0;
  const byCampaign: Record<string, { gross: number; ivt: number; net: number }> = {};

  for (const r of rows) {
    if (r.accountId !== accountId || r.pKey !== pKey) continue;
    const cid = r.campaignId ?? 'unassigned';
    if (!byCampaign[cid]) {
      byCampaign[cid] = { gross: 0, ivt: 0, net: 0 };
    }

    if (r.kind === 'IMP_SPEND' || r.kind === 'CLK_SPEND' || r.kind === 'CREDIT_DRAW') {
      const amt = Math.abs(r.deltaMicros);
      grossSpendMicros += amt;
      byCampaign[cid].gross += amt;
    } else if (r.kind === 'IVT_CLAWBACK' || r.kind === 'MANUAL_CN') {
      const amt = Math.abs(r.deltaMicros);
      ivtCreditMicros += amt;
      byCampaign[cid].ivt += amt;
    }
  }

  for (const cid of Object.keys(byCampaign)) {
    byCampaign[cid].net = byCampaign[cid].gross - byCampaign[cid].ivt;
  }

  return {
    grossSpendMicros,
    ivtCreditMicros,
    netSpendMicros: grossSpendMicros - ivtCreditMicros,
    byCampaign,
  };
}