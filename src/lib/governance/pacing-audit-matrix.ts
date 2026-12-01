import {
  AcctRec,
  CmpRow,
  LedgRow,
  PoolCfg,
  SlotOut,
} from '@/lib/types/domain';
import { calcSlot, effCap } from '@/lib/pacing/slot-calc';
import {
  buildMultiCampaignPlan,
  inferAccountTier,
  PolicyTier,
} from '@/lib/governance/pacing-policy-matrix';
import {
  reconcileSettlementPeriod,
  SettlementReconcileReport,
} from '@/lib/governance/settlement-reconciler';
import { CreditNote } from '@/lib/ledger/credit-notes';

export interface CmpDiagnosticRow {
  campaignId: string;
  title: string;
  state: CmpRow['state'];
  pMode: CmpRow['pMode'];
  effCapMicros: number;
  spentDayMicros: number;
  remDayMicros: number;
  qNextMicros: number;
  policyPermitted: boolean;
  policyQuotaMicros: number;
  policyViolations: string[];
  slotSnap: SlotOut;
}

export interface FullAcctDiagnostic {
  accountId: string;
  orgHandle: string;
  pKey: string;
  inferredTier: PolicyTier;
  generatedIso: string;
  totalDailyCapMicros: number;
  totalSpentTodayMicros: number;
  totalPolicyQuotaMicros: number;
  campaigns: CmpDiagnosticRow[];
  settlement: SettlementReconcileReport;
  healthScore: number;
  flags: string[];
}

export interface BatchDiagnosticSummary {
  pKey: string;
  evaluatedAccounts: number;
  healthyAccounts: number;
  unhealthyAccounts: number;
  totalGrossMicros: number;
  totalNetMicros: number;
  reports: FullAcctDiagnostic[];
}

export function calcHealthScore(params: {
  acct: AcctRec;
  mismatchCount: number;
  violationCount: number;
  blockedCampaigns: number;
  totalCampaigns: number;
}): number {
  let score = 100;
  if (params.acct.status === 'SUSPENDED') score -= 45;
  else if (params.acct.status === 'THROTTLED') score -= 20;
  else if (params.acct.status === 'CLOSED') score -= 60;

  score -= params.mismatchCount * 25;
  score -= params.violationCount * 8;

  if (params.totalCampaigns > 0 && params.blockedCampaigns > 0) {
    const ratio = params.blockedCampaigns / params.totalCampaigns;
    score -= Math.round(ratio * 15);
  }

  return Math.max(0, Math.min(100, score));
}

export function runFullAcctDiagnostic(params: {
  acct: AcctRec;
  campaigns: CmpRow[];
  pools: PoolCfg[];
  ledger: LedgRow[];
  invoices: import('@/lib/types/domain').InvDoc[];
  creditNotes: CreditNote[];
  pKey: string;
  nowMs: number;
  overrideTier?: PolicyTier;
}): FullAcctDiagnostic {
  const { acct, campaigns, pools, ledger, invoices, creditNotes, pKey, nowMs, overrideTier } =
    params;

  const acctCmps = campaigns.filter((c) => c.accountId === acct.accountId);
  const poolMap = new Map<string, PoolCfg>();
  for (const p of pools) {
    poolMap.set(p.groupId, p);
  }

  const inferredTier = overrideTier ?? inferAccountTier(acct);
  const plan = buildMultiCampaignPlan({
    acc: acct,
    campaigns: acctCmps,
    pools,
    nowMs,
    overrideTier: inferredTier,
  });

  const planByCmp = new Map(plan.results.map((r) => [r.campaignId, r]));
  const rows: CmpDiagnosticRow[] = [];
  let violationCount = 0;
  let blockedCampaigns = 0;

  for (const fl of acctCmps) {
    const pl = fl.groupId ? poolMap.get(fl.groupId) ?? null : null;
    const snap = calcSlot(fl, acct, nowMs, pl);
    const pol = planByCmp.get(fl.campaignId);

    const permitted = pol ? pol.permitted : snap.canBid;
    const quota = pol ? pol.adjustedQuotaMicros : snap.qNextMicros;
    const violations = pol ? [...pol.violations] : [];

    violationCount += violations.length;
    if (!permitted) blockedCampaigns += 1;

    rows.push({
      campaignId: fl.campaignId,
      title: fl.title,
      state: fl.state,
      pMode: fl.pMode,
      effCapMicros: effCap(fl),
      spentDayMicros: fl.spentDayMicros,
      remDayMicros: snap.remDayMicros,
      qNextMicros: snap.qNextMicros,
      policyPermitted: permitted,
      policyQuotaMicros: quota,
      policyViolations: violations,
      slotSnap: snap,
    });
  }

  const settlement = reconcileSettlementPeriod({
    acct,
    campaigns: acctCmps,
    ledger,
    invoices,
    creditNotes,
    pKey,
  });

  const healthScore = calcHealthScore({
    acct,
    mismatchCount: settlement.mismatches.length,
    violationCount,
    blockedCampaigns,
    totalCampaigns: acctCmps.length,
  });

  const flags: string[] = [];
  if (!settlement.matched) flags.push('SETTLEMENT_MISMATCH');
  if (violationCount > 0) flags.push('POLICY_VIOLATIONS_PRESENT');
  if (acct.prepaidMicros < 0) flags.push('PREPAID_NEGATIVE');
  if (acct.creditUsedMicros > acct.creditLimMicros) flags.push('CREDIT_OVERDRAWN');

  return {
    accountId: acct.accountId,
    orgHandle: acct.orgHandle,
    pKey,
    inferredTier,
    generatedIso: new Date(nowMs).toISOString(),
    totalDailyCapMicros: plan.totalDailyCapMicros,
    totalSpentTodayMicros: plan.totalSpentTodayMicros,
    totalPolicyQuotaMicros: plan.totalRecommendedQuotaMicros,
    campaigns: rows,
    settlement,
    healthScore,
    flags,
  };
}

export function runBatchDiagnostics(params: {
  accounts: AcctRec[];
  campaigns: CmpRow[];
  pools: PoolCfg[];
  ledger: LedgRow[];
  invoices: import('@/lib/types/domain').InvDoc[];
  creditNotes: CreditNote[];
  pKey: string;
  nowMs: number;
}): BatchDiagnosticSummary {
  const { accounts, campaigns, pools, ledger, invoices, creditNotes, pKey, nowMs } = params;
  const reports: FullAcctDiagnostic[] = [];
  let healthyAccounts = 0;
  let unhealthyAccounts = 0;
  let totalGrossMicros = 0;
  let totalNetMicros = 0;

  for (const acct of accounts) {
    const rep = runFullAcctDiagnostic({
      acct,
      campaigns,
      pools,
      ledger,
      invoices,
      creditNotes,
      pKey,
      nowMs,
    });
    reports.push(rep);
    if (rep.settlement.matched && rep.healthScore >= 60) {
      healthyAccounts += 1;
    } else {
      unhealthyAccounts += 1;
    }
    totalGrossMicros += rep.settlement.grossBookedMicros;
    totalNetMicros += rep.settlement.expectedNetMicros;
  }

  return {
    pKey,
    evaluatedAccounts: accounts.length,
    healthyAccounts,
    unhealthyAccounts,
    totalGrossMicros,
    totalNetMicros,
    reports,
  };
}