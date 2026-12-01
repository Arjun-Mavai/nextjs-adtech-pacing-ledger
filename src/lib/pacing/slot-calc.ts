import {
  AcctRec,
  CapEditIn,
  CmpRow,
  PoolCfg,
  SlotOut,
} from '@/lib/types/domain';
import { STD_WEIGHTS_24 } from '@/lib/config/seed-data';

const HRS = 24;
const THR_MIN = 0.05;
const THR_MAX = 1.5;

export function truncM(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.trunc(v);
}

export function effCap(fl: CmpRow): number {
  const maxC = Math.floor(fl.dailyCapMicros * fl.maxCarryPct);
  const cVal = Math.min(Math.max(0, fl.carryMicros), maxC);
  const lifeRem = Math.max(0, fl.lifeCapMicros - fl.spentLifeMicros);
  const raw = fl.dailyCapMicros + cVal;
  return Math.min(raw, lifeRem + fl.spentDayMicros);
}

export function normW(fl: CmpRow): number[] {
  if (fl.hrWeights && fl.hrWeights.length === HRS) {
    const s = fl.hrWeights.reduce((a, b) => a + b, 0);
    if (s > 0) return fl.hrWeights.map((x) => x / s);
  }
  return STD_WEIGHTS_24;
}

export function v1Ratio(hr: number, mode: CmpRow['pMode']): number {
  const h = Math.max(0, Math.min(23, Math.floor(hr)));
  const p = (h + 1) / HRS;
  if (mode === 'ASAP') return 1.0;
  if (mode === 'FRONTLOADED_V1') return Math.min(1.0, Math.pow(p, 0.72));
  return p;
}

export function v2Ratio(hr: number, w: number[]): number {
  const h = Math.max(0, Math.min(23, Math.floor(hr)));
  let acc = 0;
  for (let i = 0; i <= h; i++) {
    acc += w[i] ?? 0;
  }
  return Math.min(1.0, acc);
}

export function checkPoolHeadroom(
  qNext: number,
  pl: PoolCfg | null | undefined
): number {
  if (!pl) return qNext;
  const pRem = pl.poolCapMicros - pl.poolSpentMicros;
  if (pl.policy === 'STRICT_CUTOFF') {
    return pRem < qNext ? pRem : qNext;
  }
  const borrowCap = Math.floor(pl.poolCapMicros * 0.05);
  const softRem = pRem + borrowCap;
  return softRem < qNext ? softRem : qNext;
}

export function calcSlot(
  fl: CmpRow,
  acc: AcctRec,
  nowMs: number,
  pl?: PoolCfg | null
): SlotOut {
  const dUtc = new Date(nowMs);
  const dLoc = new Date(nowMs + acc.tzOffMin * 60_000);
  const hrLocal = dLoc.getUTCHours();
  const hrUtc = dUtc.getUTCHours();

  const eCap = effCap(fl);
  const isV1 = acc.useV1Curve || fl.pMode === 'FRONTLOADED_V1';
  const w = normW(fl);

  const ratio = isV1
    ? v1Ratio(hrLocal, fl.pMode)
    : fl.pMode === 'WEIGHTED_V2'
      ? v2Ratio(hrLocal, w)
      : v1Ratio(hrLocal, fl.pMode);

  const tgtSpend = truncM(eCap * ratio);
  const remDay = eCap - fl.spentDayMicros;
  const drft = tgtSpend - fl.spentDayMicros;

  const hrsLeft = Math.max(1, HRS - hrLocal);
  let qNext = truncM(remDay / hrsLeft);

  if (fl.pMode === 'ASAP') {
    qNext = remDay;
  } else if (fl.pMode === 'WEIGHTED_V2' && !isV1) {
    const remW = w.slice(hrLocal).reduce((a, b) => a + b, 0);
    const curW = w[hrLocal] ?? 1 / HRS;
    if (remW > 0) {
      qNext = truncM(remDay * (curW / remW));
    }
  }

  qNext = checkPoolHeadroom(qNext, pl);

  let thr = 1.0;
  if (eCap > 0) {
    const expSlot = eCap / HRS;
    if (expSlot > 0) {
      const r = qNext / expSlot;
      thr = Math.min(THR_MAX, r);
      if (thr > 0 && thr < THR_MIN) {
        thr = THR_MIN;
      }
    }
  }

  const inWin = nowMs >= fl.startMs && nowMs <= fl.endMs;
  const accOk = acc.status === 'ACTIVE' || acc.status === 'THROTTLED';
  const canBid =
    fl.state === 'LIVE' &&
    inWin &&
    accOk &&
    remDay > 0 &&
    qNext > 0;

  return {
    campaignId: fl.campaignId,
    accountId: fl.accountId,
    hrUtc,
    hrLocal,
    dailyCapMicros: fl.dailyCapMicros,
    effCapMicros: eCap,
    spentDayMicros: fl.spentDayMicros,
    remDayMicros: remDay,
    tgtSpendMicros: tgtSpend,
    drftMicros: drft,
    qNextMicros: qNext,
    thrFactor: Number(thr.toFixed(4)),
    canBid,
    ver: isV1 ? 'v1' : 'v2',
    tsIso: dUtc.toISOString(),
  };
}

export function reconcileCapDelta(
  fl: CmpRow,
  inp: CapEditIn
): { next: CmpRow; deltaMicros: number; flipped: boolean } {
  if (inp.newDailyMicros < 0) {
    throw new Error('newDailyMicros must be >= 0');
  }
  if (inp.newLifeMicros !== undefined && inp.newLifeMicros < inp.newDailyMicros) {
    throw new Error('newLifeMicros cannot be smaller than newDailyMicros');
  }

  const prev = fl.dailyCapMicros;
  const deltaMicros = inp.newDailyMicros - prev;

  let st = fl.state;
  if (fl.state === 'CAPPED' && inp.newDailyMicros > fl.spentDayMicros) {
    st = 'LIVE';
  }

  const next: CmpRow = {
    ...fl,
    prevCapMicros: prev,
    dailyCapMicros: truncM(inp.newDailyMicros),
    lifeCapMicros:
      inp.newLifeMicros !== undefined ? truncM(inp.newLifeMicros) : fl.lifeCapMicros,
    lastEditMs: inp.effMs,
    state: st,
  };

  return {
    next,
    deltaMicros,
    flipped: st !== fl.state,
  };
}

export function rollDay(fl: CmpRow): { carryOut: number; next: CmpRow } {
  const unspent = Math.max(0, fl.dailyCapMicros - fl.spentDayMicros);
  const maxC = Math.floor(fl.dailyCapMicros * fl.maxCarryPct);
  const carryOut = Math.min(unspent, maxC);

  const next: CmpRow = {
    ...fl,
    spentDayMicros: 0,
    carryMicros: carryOut,
    state: fl.state === 'CAPPED' ? 'LIVE' : fl.state,
  };

  return { carryOut, next };
}