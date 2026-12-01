import {
  AcctRec,
  CmpRow,
  PacingMode,
  PoolCfg,
  SlotOut,
} from '@/lib/types/domain';
import { calcSlot, effCap, normW, v1Ratio, v2Ratio } from '@/lib/pacing/slot-calc';

export type PolicyTier = 'STANDARD' | 'ENTERPRISE_GUARDED' | 'AGGRESSIVE_BURST' | 'CONSERVATIVE_HOLD';

export interface PolicyRuleCfg {
  tier: PolicyTier;
  maxHourlySpendPct: number;
  minReserveRatio: number;
  allowBurstOnUnderPacing: boolean;
  burstMultiplierCap: number;
  softCapBufferMicros: number;
  requireLiveCampaign: boolean;
  blockOnThrottledAcct: boolean;
}

export interface PolicyEvalResult {
  campaignId: string;
  accountId: string;
  tier: PolicyTier;
  permitted: boolean;
  adjustedQuotaMicros: number;
  adjustedThrottle: number;
  reserveHeldMicros: number;
  violations: string[];
  notes: string[];
}

export interface MultiCampaignPlan {
  accountId: string;
  evaluatedAtIso: string;
  totalDailyCapMicros: number;
  totalSpentTodayMicros: number;
  totalRecommendedQuotaMicros: number;
  results: PolicyEvalResult[];
}

export const TIER_POLICY_MATRIX: Record<PolicyTier, PolicyRuleCfg> = {
  STANDARD: {
    tier: 'STANDARD',
    maxHourlySpendPct: 0.25,
    minReserveRatio: 0.05,
    allowBurstOnUnderPacing: true,
    burstMultiplierCap: 1.35,
    softCapBufferMicros: 500_000,
    requireLiveCampaign: true,
    blockOnThrottledAcct: false,
  },
  ENTERPRISE_GUARDED: {
    tier: 'ENTERPRISE_GUARDED',
    maxHourlySpendPct: 0.15,
    minReserveRatio: 0.12,
    allowBurstOnUnderPacing: false,
    burstMultiplierCap: 1.05,
    softCapBufferMicros: 1_000_000,
    requireLiveCampaign: true,
    blockOnThrottledAcct: true,
  },
  AGGRESSIVE_BURST: {
    tier: 'AGGRESSIVE_BURST',
    maxHourlySpendPct: 0.45,
    minReserveRatio: 0.02,
    allowBurstOnUnderPacing: true,
    burstMultiplierCap: 1.5,
    softCapBufferMicros: 100_000,
    requireLiveCampaign: true,
    blockOnThrottledAcct: false,
  },
  CONSERVATIVE_HOLD: {
    tier: 'CONSERVATIVE_HOLD',
    maxHourlySpendPct: 0.08,
    minReserveRatio: 0.2,
    allowBurstOnUnderPacing: false,
    burstMultiplierCap: 1.0,
    softCapBufferMicros: 2_500_000,
    requireLiveCampaign: true,
    blockOnThrottledAcct: true,
  },
};

export function inferAccountTier(acc: AcctRec): PolicyTier {
  if (acc.status === 'THROTTLED' || acc.status === 'SUSPENDED') {
    return 'CONSERVATIVE_HOLD';
  }
  if (acc.billingMode === 'CREDIT_LINE' && acc.creditLimMicros >= 2_000_000_000_000) {
    return 'ENTERPRISE_GUARDED';
  }
  if (acc.useV1Curve) {
    return 'STANDARD';
  }
  if (acc.prepaidMicros >= 400_000_000_000) {
    return 'AGGRESSIVE_BURST';
  }
  return 'STANDARD';
}

export function calcReserveMicros(fl: CmpRow, rule: PolicyRuleCfg): number {
  const eCap = effCap(fl);
  const ratioFloor = Math.trunc(eCap * rule.minReserveRatio);
  return Math.max(rule.softCapBufferMicros, ratioFloor);
}

export function applyHourlyCeiling(
  quotaMicros: number,
  fl: CmpRow,
  rule: PolicyRuleCfg
): { quota: number; capped: boolean } {
  const eCap = effCap(fl);
  const ceiling = Math.trunc(eCap * rule.maxHourlySpendPct);
  if (ceiling <= 0) {
    return { quota: 0, capped: quotaMicros > 0 };
  }
  if (quotaMicros > ceiling) {
    return { quota: ceiling, capped: true };
  }
  return { quota: quotaMicros, capped: false };
}

export function evaluateCampaignPolicy(params: {
  fl: CmpRow;
  acc: AcctRec;
  slot: SlotOut;
  tier?: PolicyTier;
  pl?: PoolCfg | null;
}): PolicyEvalResult {
  const { fl, acc, slot, pl } = params;
  const tier = params.tier ?? inferAccountTier(acc);
  const rule = TIER_POLICY_MATRIX[tier];
  const violations: string[] = [];
  const notes: string[] = [];

  if (rule.requireLiveCampaign && fl.state !== 'LIVE') {
    violations.push(`CAMPAIGN_STATE_${fl.state}`);
  }

  if (rule.blockOnThrottledAcct && acc.status === 'THROTTLED') {
    violations.push('ACCOUNT_THROTTLED_BLOCKED');
  }

  if (acc.status === 'SUSPENDED' || acc.status === 'CLOSED') {
    violations.push(`ACCOUNT_${acc.status}`);
  }

  const reserveHeldMicros = calcReserveMicros(fl, rule);
  const spendableRem = Math.max(0, slot.remDayMicros - reserveHeldMicros);

  let q = Math.min(slot.qNextMicros, spendableRem);
  if (q < 0) q = 0;

  if (slot.drftMicros > 0 && rule.allowBurstOnUnderPacing) {
    const boosted = Math.trunc(q * Math.min(rule.burstMultiplierCap, slot.thrFactor));
    if (boosted <= spendableRem) {
      q = boosted;
      notes.push('burst_applied_for_positive_drift');
    }
  } else if (!rule.allowBurstOnUnderPacing && slot.thrFactor > 1.0) {
    q = Math.trunc(q / slot.thrFactor);
    notes.push('burst_suppressed_by_policy');
  }

  const ceilRes = applyHourlyCeiling(q, fl, rule);
  q = ceilRes.quota;
  if (ceilRes.capped) {
    violations.push('HOURLY_CEILING_CLAMPED');
  }

  if (pl && pl.policy === 'STRICT_CUTOFF') {
    const pRem = Math.max(0, pl.poolCapMicros - pl.poolSpentMicros);
    if (q > pRem) {
      q = pRem;
      notes.push('clamped_to_pool_remaining');
    }
  }

  const permitted = violations.length === 0 && slot.canBid && q > 0;
  const adjustedThrottle =
    slot.effCapMicros > 0
      ? Number(Math.min(1.5, Math.max(0.05, q / (slot.effCapMicros / 24))).toFixed(4))
      : 0;

  return {
    campaignId: fl.campaignId,
    accountId: acc.accountId,
    tier,
    permitted,
    adjustedQuotaMicros: permitted ? q : 0,
    adjustedThrottle: permitted ? adjustedThrottle : 0,
    reserveHeldMicros,
    violations,
    notes,
  };
}

export function buildMultiCampaignPlan(params: {
  acc: AcctRec;
  campaigns: CmpRow[];
  pools: PoolCfg[];
  nowMs: number;
  overrideTier?: PolicyTier;
}): MultiCampaignPlan {
  const { acc, campaigns, pools, nowMs, overrideTier } = params;
  const poolMap = new Map<string, PoolCfg>();
  for (const p of pools) {
    poolMap.set(p.groupId, p);
  }

  let totalDailyCapMicros = 0;
  let totalSpentTodayMicros = 0;
  let totalRecommendedQuotaMicros = 0;
  const results: PolicyEvalResult[] = [];

  for (const fl of campaigns) {
    totalDailyCapMicros += fl.dailyCapMicros;
    totalSpentTodayMicros += fl.spentDayMicros;

    const pl = fl.groupId ? poolMap.get(fl.groupId) ?? null : null;
    const slot = calcSlot(fl, acc, nowMs, pl);
    const res = evaluateCampaignPolicy({
      fl,
      acc,
      slot,
      tier: overrideTier,
      pl,
    });

    totalRecommendedQuotaMicros += res.adjustedQuotaMicros;
    results.push(res);
  }

  return {
    accountId: acc.accountId,
    evaluatedAtIso: new Date(nowMs).toISOString(),
    totalDailyCapMicros,
    totalSpentTodayMicros,
    totalRecommendedQuotaMicros,
    results,
  };
}

export function simulateModeSwitch(
  fl: CmpRow,
  acc: AcctRec,
  nowMs: number,
  targetMode: PacingMode
): { before: SlotOut; after: SlotOut; quotaDeltaMicros: number } {
  const pl: PoolCfg | null = null;
  const before = calcSlot(fl, acc, nowMs, pl);
  const modified: CmpRow = { ...fl, pMode: targetMode };

  if (targetMode === 'WEIGHTED_V2') {
    const w = normW(modified);
    void v2Ratio(new Date(nowMs + acc.tzOffMin * 60_000).getUTCHours(), w);
  } else {
    void v1Ratio(new Date(nowMs + acc.tzOffMin * 60_000).getUTCHours(), targetMode);
  }

  const after = calcSlot(modified, acc, nowMs, pl);
  return {
    before,
    after,
    quotaDeltaMicros: after.qNextMicros - before.qNextMicros,
  };
}