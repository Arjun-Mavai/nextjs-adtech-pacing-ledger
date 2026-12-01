import { AcctRec, CmpRow, LedgRow } from '@/lib/types/domain';

export type AnomalyKind =
  | 'SUDDEN_BURN_SPIKE'
  | 'HIGH_CLAWBACK_RATIO'
  | 'STALE_ZERO_PACING'
  | 'FLOOR_UNDERCUT_DRIFT'
  | 'CREDIT_UTIL_HIGH';

export interface AnomalySignal {
  kind: AnomalyKind;
  score: number;
  accountId: string;
  campaignId: string | null;
  observedMicros: number;
  baselineMicros: number;
  summary: string;
}

export interface CampaignAnomalyProfile {
  campaignId: string;
  accountId: string;
  burnRateRatio: number;
  clawbackRatio: number;
  riskScore: number;
  signals: AnomalySignal[];
}

export interface AccountAnomalyReport {
  accountId: string;
  pKey: string;
  evaluatedAtIso: string;
  overallRiskScore: number;
  highRisk: boolean;
  campaignProfiles: CampaignAnomalyProfile[];
  accountSignals: AnomalySignal[];
}

export function calcBurnRateRatio(fl: CmpRow, elapsedDayRatio: number): number {
  const safeElapsed = Math.max(0.05, Math.min(1.0, elapsedDayRatio));
  const cap = Math.max(1, fl.dailyCapMicros);
  const actualSpendRatio = fl.spentDayMicros / cap;
  return Number((actualSpendRatio / safeElapsed).toFixed(4));
}

export function calcClawbackRatio(
  rows: LedgRow[],
  accountId: string,
  campaignId: string,
  pKey: string
): number {
  let spend = 0;
  let claw = 0;

  for (const r of rows) {
    if (r.accountId !== accountId || r.pKey !== pKey) continue;
    if (r.campaignId !== campaignId) continue;

    if (r.kind === 'IMP_SPEND' || r.kind === 'CLK_SPEND' || r.kind === 'CREDIT_DRAW') {
      spend += Math.abs(r.deltaMicros);
    } else if (r.kind === 'IVT_CLAWBACK' || r.kind === 'MANUAL_CN') {
      claw += Math.abs(r.deltaMicros);
    }
  }

  if (spend <= 0) return claw > 0 ? 1.0 : 0;
  return Number((claw / spend).toFixed(4));
}

export function detectCampaignAnomalies(params: {
  fl: CmpRow;
  acc: AcctRec;
  ledger: LedgRow[];
  pKey: string;
  nowMs: number;
}): CampaignAnomalyProfile {
  const { fl, acc, ledger, pKey, nowMs } = params;
  const signals: AnomalySignal[] = [];

  const dLoc = new Date(nowMs + acc.tzOffMin * 60_000);
  const hrLocal = dLoc.getUTCHours();
  const elapsedDayRatio = (hrLocal + 1) / 24;

  const burnRateRatio = calcBurnRateRatio(fl, elapsedDayRatio);
  const expectedToNow = Math.trunc(fl.dailyCapMicros * elapsedDayRatio);

  if (burnRateRatio > 1.65 && fl.spentDayMicros > expectedToNow) {
    const sigScore = Math.min(45, Math.round((burnRateRatio - 1.0) * 30));
    signals.push({
      kind: 'SUDDEN_BURN_SPIKE',
      score: sigScore,
      accountId: acc.accountId,
      campaignId: fl.campaignId,
      observedMicros: fl.spentDayMicros,
      baselineMicros: expectedToNow,
      summary: 'daily spend velocity significantly ahead of elapsed day schedule',
    });
  }

  if (fl.state === 'LIVE' && hrLocal >= 12 && fl.spentDayMicros === 0) {
    signals.push({
      kind: 'STALE_ZERO_PACING',
      score: 20,
      accountId: acc.accountId,
      campaignId: fl.campaignId,
      observedMicros: 0,
      baselineMicros: expectedToNow,
      summary: 'live campaign has zero spend past midday local hour',
    });
  }

  const clawbackRatio = calcClawbackRatio(ledger, acc.accountId, fl.campaignId, pKey);
  if (clawbackRatio >= 0.25) {
    const cbScore = Math.min(50, Math.round(clawbackRatio * 100));
    signals.push({
      kind: 'HIGH_CLAWBACK_RATIO',
      score: cbScore,
      accountId: acc.accountId,
      campaignId: fl.campaignId,
      observedMicros: Math.trunc(fl.spentDayMicros * clawbackRatio),
      baselineMicros: fl.spentDayMicros,
      summary: 'clawback or credit note ratio high relative to campaign spend',
    });
  }

  const riskScore = Math.min(
    100,
    signals.reduce((sum, s) => sum + s.score, 0)
  );

  return {
    campaignId: fl.campaignId,
    accountId: acc.accountId,
    burnRateRatio,
    clawbackRatio,
    riskScore,
    signals,
  };
}

export function detectAccountAnomalies(params: {
  acc: AcctRec;
  campaigns: CmpRow[];
  ledger: LedgRow[];
  pKey: string;
  nowMs: number;
}): AccountAnomalyReport {
  const { acc, campaigns, ledger, pKey, nowMs } = params;
  const acctCmps = campaigns.filter((c) => c.accountId === acc.accountId);
  const accountSignals: AnomalySignal[] = [];

  if (acc.creditLimMicros > 0) {
    const util = acc.creditUsedMicros / acc.creditLimMicros;
    if (util >= 0.85) {
      accountSignals.push({
        kind: 'CREDIT_UTIL_HIGH',
        score: util >= 1.0 ? 55 : 30,
        accountId: acc.accountId,
        campaignId: null,
        observedMicros: acc.creditUsedMicros,
        baselineMicros: acc.creditLimMicros,
        summary: 'credit line utilization at or above threshold',
      });
    }
  }

  const campaignProfiles = acctCmps.map((fl) =>
    detectCampaignAnomalies({ fl, acc, ledger, pKey, nowMs })
  );

  const maxCmpRisk = campaignProfiles.reduce(
    (max, p) => Math.max(max, p.riskScore),
    0
  );
  const acctRisk = accountSignals.reduce((sum, s) => sum + s.score, 0);
  const overallRiskScore = Math.min(100, Math.max(maxCmpRisk, acctRisk));

  return {
    accountId: acc.accountId,
    pKey,
    evaluatedAtIso: new Date(nowMs).toISOString(),
    overallRiskScore,
    highRisk: overallRiskScore >= 50,
    campaignProfiles,
    accountSignals,
  };
}

export function filterHighRiskAccounts(
  reports: AccountAnomalyReport[],
  minScore = 50
): AccountAnomalyReport[] {
  return reports
    .filter((r) => r.overallRiskScore >= minScore)
    .sort((a, b) => b.overallRiskScore - a.overallRiskScore);
}