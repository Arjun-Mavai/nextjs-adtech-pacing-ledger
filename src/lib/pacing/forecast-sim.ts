import {
  AcctRec,
  CmpRow,
  PoolCfg,
  SlotOut,
} from '@/lib/types/domain';
import { calcSlot, effCap, normW, v1Ratio, v2Ratio } from '@/lib/pacing/slot-calc';

export interface HrProj {
  hrLocal: number;
  startSpentMicros: number;
  projSpendMicros: number;
  endSpentMicros: number;
  qNextMicros: number;
  thrFactor: number;
  canBid: boolean;
}

export interface DayForecast {
  campaignId: string;
  accountId: string;
  startHrLocal: number;
  effCapMicros: number;
  projEndSpentMicros: number;
  projUnspentMicros: number;
  exhaustHrLocal: number | null;
  fillRatePct: number;
  hours: HrProj[];
}

export interface PoolContentionOut {
  groupId: string;
  poolCapMicros: number;
  projTotalDemandMicros: number;
  overflowMicros: number;
  cutoverHrLocal: number | null;
  memberShares: Record<string, number>;
}

export function simDayForecast(params: {
  fl: CmpRow;
  acc: AcctRec;
  nowMs: number;
  pl?: PoolCfg | null;
  demandMult?: number;
}): DayForecast {
  const { fl, acc, nowMs, pl } = params;
  const dMult = Math.max(0.1, Math.min(2.5, params.demandMult ?? 1.0));
  const dLoc = new Date(nowMs + acc.tzOffMin * 60_000);
  const startHr = dLoc.getUTCHours();

  const simFl: CmpRow = { ...fl, hrWeights: [...fl.hrWeights] };
  const simPl: PoolCfg | null = pl ? { ...pl, members: [...pl.members] } : null;

  const hours: HrProj[] = [];
  let exhaustHrLocal: number | null = null;
  const eCap = effCap(simFl);

  for (let h = startHr; h < 24; h++) {
    const stepMs = nowMs + (h - startHr) * 3_600_000;
    const snap: SlotOut = calcSlot(simFl, acc, stepMs, simPl);
    const startSpent = simFl.spentDayMicros;

    let stepSpend = 0;
    if (snap.canBid && snap.qNextMicros > 0) {
      stepSpend = Math.trunc(snap.qNextMicros * dMult);
      const rem = Math.max(0, eCap - simFl.spentDayMicros);
      if (stepSpend > rem) stepSpend = rem;
      if (simPl && simPl.policy === 'STRICT_CUTOFF') {
        const pRem = Math.max(0, simPl.poolCapMicros - simPl.poolSpentMicros);
        if (stepSpend > pRem) stepSpend = pRem;
      }
    }

    simFl.spentDayMicros += stepSpend;
    simFl.spentLifeMicros += stepSpend;
    if (simPl) {
      simPl.poolSpentMicros += stepSpend;
    }

    if (exhaustHrLocal === null && simFl.spentDayMicros >= eCap) {
      exhaustHrLocal = h;
    }

    hours.push({
      hrLocal: h,
      startSpentMicros: startSpent,
      projSpendMicros: stepSpend,
      endSpentMicros: simFl.spentDayMicros,
      qNextMicros: snap.qNextMicros,
      thrFactor: snap.thrFactor,
      canBid: snap.canBid,
    });
  }

  const projEnd = simFl.spentDayMicros;
  const projUnspent = Math.max(0, eCap - projEnd);
  const fillRatePct = eCap > 0 ? Number(((projEnd / eCap) * 100).toFixed(2)) : 0;

  return {
    campaignId: fl.campaignId,
    accountId: fl.accountId,
    startHrLocal: startHr,
    effCapMicros: eCap,
    projEndSpentMicros: projEnd,
    projUnspentMicros: projUnspent,
    exhaustHrLocal,
    fillRatePct,
    hours,
  };
}

export function simPoolContention(params: {
  pl: PoolCfg;
  members: CmpRow[];
  acc: AcctRec;
  nowMs: number;
}): PoolContentionOut {
  const { pl, members, acc, nowMs } = params;
  const dLoc = new Date(nowMs + acc.tzOffMin * 60_000);
  const startHr = dLoc.getUTCHours();

  const clones = members.map((m) => ({ ...m, hrWeights: [...m.hrWeights] }));
  let poolSpent = pl.poolSpentMicros;
  let cutoverHr: number | null = null;
  let totalDemand = pl.poolSpentMicros;
  const shares: Record<string, number> = {};

  for (const c of clones) {
    shares[c.campaignId] = c.spentDayMicros;
  }

  for (let h = startHr; h < 24; h++) {
    const stepMs = nowMs + (h - startHr) * 3_600_000;
    const hrDemands: { cmp: CmpRow; want: number }[] = [];
    let sumWant = 0;

    for (const c of clones) {
      const snap = calcSlot(c, acc, stepMs, null);
      const want = snap.canBid ? Math.max(0, snap.qNextMicros) : 0;
      hrDemands.push({ cmp: c, want });
      sumWant += want;
    }

    totalDemand += sumWant;
    const pRem = Math.max(0, pl.poolCapMicros - poolSpent);

    if (sumWant > pRem && cutoverHr === null) {
      cutoverHr = h;
    }

    for (const item of hrDemands) {
      if (item.want <= 0) continue;
      let granted = item.want;
      if (sumWant > pRem && sumWant > 0) {
        granted = Math.trunc((item.want / sumWant) * pRem);
      }
      item.cmp.spentDayMicros += granted;
      item.cmp.spentLifeMicros += granted;
      poolSpent += granted;
      shares[item.cmp.campaignId] = (shares[item.cmp.campaignId] ?? 0) + granted;
    }
  }

  return {
    groupId: pl.groupId,
    poolCapMicros: pl.poolCapMicros,
    projTotalDemandMicros: totalDemand,
    overflowMicros: Math.max(0, totalDemand - pl.poolCapMicros),
    cutoverHrLocal: cutoverHr,
    memberShares: shares,
  };
}

export function compareCurveDrift(
  fl: CmpRow,
  acc: AcctRec,
  hrLocal: number
): { v1TargetMicros: number; v2TargetMicros: number; diffMicros: number } {
  const eCap = effCap(fl);
  const w = normW(fl);
  const r1 = v1Ratio(hrLocal, fl.pMode);
  const r2 = v2Ratio(hrLocal, w);
  const v1T = Math.trunc(eCap * r1);
  const v2T = Math.trunc(eCap * r2);
  return {
    v1TargetMicros: v1T,
    v2TargetMicros: v2T,
    diffMicros: v2T - v1T,
  };
}