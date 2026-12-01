import {
  AcctRec,
  CmpRow,
  PoolCfg,
  SlotOut,
} from '@/lib/types/domain';
import { calcSlot, effCap } from '@/lib/pacing/slot-calc';
import { PolicyTier, inferAccountTier } from '@/lib/governance/pacing-policy-matrix';

export interface RebalanceCandidate {
  campaignId: string;
  title: string;
  pMode: CmpRow['pMode'];
  curQuotaMicros: number;
  maxAllowedQuotaMicros: number;
  unspentDayMicros: number;
  utilizationRatio: number;
  priorityScore: number;
}

export interface RebalanceMove {
  fromCampaignId: string;
  toCampaignId: string;
  deltaMicros: number;
  reason: string;
}

export interface QuotaRebalancePlan {
  accountId: string;
  evaluatedAtIso: string;
  tier: PolicyTier;
  poolCapMicros: number | null;
  totalPoolSpentMicros: number;
  surplusPoolMicros: number;
  candidates: RebalanceCandidate[];
  moves: RebalanceMove[];
  finalQuotasByCampaign: Record<string, number>;
}

export interface DriftWindowSample {
  hrUtc: number;
  expectedSpendMicros: number;
  actualSpendMicros: number;
  varianceMicros: number;
  variancePct: number;
  severity: 'NORMAL' | 'WARN' | 'ALERT';
}

export interface DriftSeriesReport {
  campaignId: string;
  accountId: string;
  pMode: CmpRow['pMode'];
  samples: DriftWindowSample[];
  maxAbsVarianceMicros: number;
  alertCount: number;
  warnCount: number;
}

export function calcCampaignPriority(
  fl: CmpRow,
  snap: SlotOut,
  nowMs: number
): number {
  let score = 50;
  if (fl.pMode === 'ASAP') score += 25;
  else if (fl.pMode === 'WEIGHTED_V2') score += 15;
  else if (fl.pMode === 'FRONTLOADED_V1') score += 10;

  if (snap.drftMicros > 0) {
    score += 15;
  } else if (snap.drftMicros < 0) {
    score -= 10;
  }

  const totalDur = Math.max(1, fl.endMs - fl.startMs);
  const elapsed = Math.max(0, Math.min(totalDur, nowMs - fl.startMs));
  const flightPct = elapsed / totalDur;
  const spendPct = fl.lifeCapMicros > 0 ? fl.spentLifeMicros / fl.lifeCapMicros : 0;

  if (flightPct > spendPct + 0.1) {
    score += 12;
  } else if (spendPct > flightPct + 0.15) {
    score -= 12;
  }

  return Math.max(1, Math.min(100, score));
}

export function buildRebalanceCandidates(params: {
  campaigns: CmpRow[];
  acc: AcctRec;
  nowMs: number;
  pl?: PoolCfg | null;
}): RebalanceCandidate[] {
  const { campaigns, acc, nowMs, pl } = params;
  const out: RebalanceCandidate[] = [];

  for (const fl of campaigns) {
    if (fl.state !== 'LIVE') continue;
    const snap = calcSlot(fl, acc, nowMs, pl);
    const eCap = effCap(fl);
    const unspent = Math.max(0, eCap - fl.spentDayMicros);
    const util = eCap > 0 ? Number((fl.spentDayMicros / eCap).toFixed(4)) : 0;
    const priorityScore = calcCampaignPriority(fl, snap, nowMs);
    const maxAllowed = Math.min(unspent, Math.max(snap.qNextMicros * 2, snap.qNextMicros));

    out.push({
      campaignId: fl.campaignId,
      title: fl.title,
      pMode: fl.pMode,
      curQuotaMicros: Math.max(0, snap.qNextMicros),
      maxAllowedQuotaMicros: Math.max(0, maxAllowed),
      unspentDayMicros: unspent,
      utilizationRatio: util,
      priorityScore,
    });
  }

  return out.sort((a, b) => b.priorityScore - a.priorityScore);
}

export function planQuotaRebalance(params: {
  acc: AcctRec;
  campaigns: CmpRow[];
  pl?: PoolCfg | null;
  nowMs: number;
  overrideTier?: PolicyTier;
}): QuotaRebalancePlan {
  const { acc, campaigns, pl, nowMs, overrideTier } = params;
  const tier = overrideTier ?? inferAccountTier(acc);
  const candidates = buildRebalanceCandidates({ campaigns, acc, nowMs, pl });

  const quotas = new Map<string, number>();
  for (const c of candidates) {
    quotas.set(c.campaignId, c.curQuotaMicros);
  }

  const moves: RebalanceMove[] = [];
  let surplusPoolMicros = 0;
  let totalPoolSpentMicros = 0;

  if (pl) {
    totalPoolSpentMicros = pl.poolSpentMicros;
    const pRem = Math.max(0, pl.poolCapMicros - pl.poolSpentMicros);
    let allocatedSum = 0;
    for (const qVal of quotas.values()) {
      allocatedSum += qVal;
    }
    if (allocatedSum > pRem) {
      surplusPoolMicros = allocatedSum - pRem;
    }
  }

  const donors = [...candidates]
    .filter((c) => c.utilizationRatio >= 0.85 && c.curQuotaMicros > 0)
    .sort((a, b) => a.priorityScore - b.priorityScore);

  const receivers = [...candidates]
    .filter((c) => c.utilizationRatio < 0.7 && c.curQuotaMicros < c.maxAllowedQuotaMicros)
    .sort((a, b) => b.priorityScore - a.priorityScore);

  for (const donor of donors) {
    let curDonorQ = quotas.get(donor.campaignId) ?? 0;
    const trimAmt = Math.trunc(curDonorQ * 0.25);
    if (trimAmt <= 0) continue;

    let remToMove = trimAmt;
    for (const recv of receivers) {
      if (remToMove <= 0) break;
      if (recv.campaignId === donor.campaignId) continue;

      const curRecvQ = quotas.get(recv.campaignId) ?? 0;
      const room = Math.max(0, recv.maxAllowedQuotaMicros - curRecvQ);
      if (room <= 0) continue;

      const transfer = Math.min(remToMove, room);
      if (transfer > 0) {
        curDonorQ -= transfer;
        quotas.set(donor.campaignId, curDonorQ);
        quotas.set(recv.campaignId, curRecvQ + transfer);
        remToMove -= transfer;

        moves.push({
          fromCampaignId: donor.campaignId,
          toCampaignId: recv.campaignId,
          deltaMicros: transfer,
          reason: 'REALLOCATE_NEAR_CAP_TO_UNDERPACED',
        });
      }
    }
  }

  const finalQuotasByCampaign: Record<string, number> = {};
  for (const [cid, val] of quotas.entries()) {
    finalQuotasByCampaign[cid] = val;
  }

  return {
    accountId: acc.accountId,
    evaluatedAtIso: new Date(nowMs).toISOString(),
    tier,
    poolCapMicros: pl ? pl.poolCapMicros : null,
    totalPoolSpentMicros,
    surplusPoolMicros,
    candidates,
    moves,
    finalQuotasByCampaign,
  };
}

export function buildDriftSeries(params: {
  fl: CmpRow;
  acc: AcctRec;
  dayStartMs: number;
  hourlyActuals: Record<number, number>;
}): DriftSeriesReport {
  const { fl, acc, dayStartMs, hourlyActuals } = params;
  const samples: DriftWindowSample[] = [];
  let maxAbsVarianceMicros = 0;
  let alertCount = 0;
  let warnCount = 0;

  for (let h = 0; h < 24; h++) {
    const tsMs = dayStartMs + h * 3_600_000;
    const snap = calcSlot(fl, acc, tsMs, null);
    const expectedSpendMicros = snap.tgtSpendMicros;
    const actualSpendMicros = hourlyActuals[h] ?? fl.spentDayMicros;
    const varianceMicros = actualSpendMicros - expectedSpendMicros;
    const absVar = Math.abs(varianceMicros);
    if (absVar > maxAbsVarianceMicros) {
      maxAbsVarianceMicros = absVar;
    }

    const variancePct =
      expectedSpendMicros > 0
        ? Number(((varianceMicros / expectedSpendMicros) * 100).toFixed(2))
        : 0;

    let severity: DriftWindowSample['severity'] = 'NORMAL';
    const absPct = Math.abs(variancePct);
    if (absPct >= 35) {
      severity = 'ALERT';
      alertCount += 1;
    } else if (absPct >= 15) {
      severity = 'WARN';
      warnCount += 1;
    }

    samples.push({
      hrUtc: h,
      expectedSpendMicros,
      actualSpendMicros,
      varianceMicros,
      variancePct,
      severity,
    });
  }

  return {
    campaignId: fl.campaignId,
    accountId: fl.accountId,
    pMode: fl.pMode,
    samples,
    maxAbsVarianceMicros,
    alertCount,
    warnCount,
  };
}

export function summarizeFleetHealth(reports: QuotaRebalancePlan[]): {
  accountCount: number;
  totalMoves: number;
  totalSurplusMicros: number;
  byTier: Record<string, number>;
} {
  let totalMoves = 0;
  let totalSurplusMicros = 0;
  const byTier: Record<string, number> = {};

  for (const r of reports) {
    totalMoves += r.moves.length;
    totalSurplusMicros += r.surplusPoolMicros;
    byTier[r.tier] = (byTier[r.tier] ?? 0) + 1;
  }

  return {
    accountCount: reports.length,
    totalMoves,
    totalSurplusMicros,
    byTier,
  };
}