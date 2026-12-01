import { CmpRow, SlotOut } from '@/lib/types/domain';

export interface SspProfile {
  sspId: string;
  auctionType: 'FIRST_PRICE' | 'SECOND_PRICE';
  takeRateBps: number;
  histWinRate: number;
  avgClearRatio: number;
  minBidMicros: number;
}

export interface BidReqCtx {
  reqId: string;
  ssp: SspProfile;
  cmp: CmpRow;
  slot: SlotOut;
  estCtr: number;
  estCvr: number;
  targetCpaMicros: number;
  floorMicros: number;
}

export interface BidDecision {
  reqId: string;
  campaignId: string;
  shouldBid: boolean;
  reason: string;
  rawValMicros: number;
  shadedBidMicros: number;
  netBidMicros: number;
  shadeFactor: number;
  pacingMult: number;
}

export interface HistAuctionSample {
  bidMicros: number;
  clearMicros: number;
  won: boolean;
}

const MAX_SHADE = 0.98;
const MIN_SHADE = 0.35;

export function calcRawValuation(
  estCtr: number,
  estCvr: number,
  targetCpaMicros: number
): number {
  if (estCtr <= 0 || estCvr <= 0 || targetCpaMicros <= 0) return 0;
  const val = estCtr * estCvr * targetCpaMicros;
  return Math.trunc(val);
}

export function estShadeFactor(ssp: SspProfile, pacingMult: number): number {
  if (ssp.auctionType === 'SECOND_PRICE') {
    return 1.0;
  }

  let base = ssp.avgClearRatio;
  if (ssp.histWinRate > 0.65) {
    base -= (ssp.histWinRate - 0.65) * 0.25;
  } else if (ssp.histWinRate < 0.2) {
    base += (0.2 - ssp.histWinRate) * 0.3;
  }

  if (pacingMult < 0.8) {
    base *= 0.92;
  } else if (pacingMult > 1.15) {
    base *= 1.06;
  }

  return Number(Math.max(MIN_SHADE, Math.min(MAX_SHADE, base)).toFixed(4));
}

export function applySspTakeRate(bidMicros: number, takeRateBps: number): number {
  const bps = Math.max(0, Math.min(5000, takeRateBps));
  const net = bidMicros * (1 - bps / 10_000);
  return Math.trunc(net);
}

export function evaluateBid(ctx: BidReqCtx): BidDecision {
  const { reqId, ssp, cmp, slot, estCtr, estCvr, targetCpaMicros, floorMicros } = ctx;

  if (!slot.canBid) {
    return {
      reqId,
      campaignId: cmp.campaignId,
      shouldBid: false,
      reason: 'PACING_BLOCKED',
      rawValMicros: 0,
      shadedBidMicros: 0,
      netBidMicros: 0,
      shadeFactor: 1,
      pacingMult: slot.thrFactor,
    };
  }

  const rawValMicros = calcRawValuation(estCtr, estCvr, targetCpaMicros);
  if (rawValMicros <= 0) {
    return {
      reqId,
      campaignId: cmp.campaignId,
      shouldBid: false,
      reason: 'ZERO_VALUATION',
      rawValMicros: 0,
      shadedBidMicros: 0,
      netBidMicros: 0,
      shadeFactor: 1,
      pacingMult: slot.thrFactor,
    };
  }

  const pacingMult = slot.thrFactor;
  const pacedVal = Math.trunc(rawValMicros * pacingMult);
  const shadeFactor = estShadeFactor(ssp, pacingMult);
  const shadedBidMicros = Math.trunc(pacedVal * shadeFactor);
  const netBidMicros = applySspTakeRate(shadedBidMicros, ssp.takeRateBps);

  const effFloor = Math.max(floorMicros, cmp.floorMicros, ssp.minBidMicros);
  if (shadedBidMicros < effFloor) {
    return {
      reqId,
      campaignId: cmp.campaignId,
      shouldBid: false,
      reason: 'BELOW_FLOOR',
      rawValMicros,
      shadedBidMicros,
      netBidMicros,
      shadeFactor,
      pacingMult,
    };
  }

  if (shadedBidMicros > slot.qNextMicros) {
    return {
      reqId,
      campaignId: cmp.campaignId,
      shouldBid: false,
      reason: 'EXCEEDS_SLOT_QUOTA',
      rawValMicros,
      shadedBidMicros,
      netBidMicros,
      shadeFactor,
      pacingMult,
    };
  }

  return {
    reqId,
    campaignId: cmp.campaignId,
    shouldBid: true,
    reason: 'OK',
    rawValMicros,
    shadedBidMicros,
    netBidMicros,
    shadeFactor,
    pacingMult,
  };
}

export function recalibrateSspCurve(
  ssp: SspProfile,
  samples: HistAuctionSample[]
): SspProfile {
  if (samples.length === 0) return { ...ssp };

  let wins = 0;
  let ratioSum = 0;
  let ratioCnt = 0;

  for (const s of samples) {
    if (s.won) {
      wins += 1;
      if (s.bidMicros > 0 && s.clearMicros > 0) {
        ratioSum += Math.min(1, s.clearMicros / s.bidMicros);
        ratioCnt += 1;
      }
    }
  }

  const obsWinRate = wins / samples.length;
  const obsClearRatio = ratioCnt > 0 ? ratioSum / ratioCnt : ssp.avgClearRatio;

  const alpha = 0.35;
  const nextWin = ssp.histWinRate * (1 - alpha) + obsWinRate * alpha;
  const nextClear = ssp.avgClearRatio * (1 - alpha) + obsClearRatio * alpha;

  return {
    ...ssp,
    histWinRate: Number(nextWin.toFixed(4)),
    avgClearRatio: Number(nextClear.toFixed(4)),
  };
}