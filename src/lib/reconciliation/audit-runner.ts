import {
  AcctRec,
  CmpRow,
  LedgRow,
  PoolCfg,
} from '@/lib/types/domain';

export type AuditSeverity = 'INFO' | 'WARN' | 'CRITICAL';

export interface AuditFinding {
  code: string;
  severity: AuditSeverity;
  accountId: string;
  entityId: string;
  expectedMicros: number;
  actualMicros: number;
  driftMicros: number;
  detail: string;
}

export interface AcctAuditReport {
  accountId: string;
  pKey: string;
  checkedAtIso: string;
  findings: AuditFinding[];
  totalLedgerSpendMicros: number;
  totalCmpSpentMicros: number;
  totalIvtClawbackMicros: number;
  healthy: boolean;
}

export function auditAccountPeriod(params: {
  acct: AcctRec;
  campaigns: CmpRow[];
  pools: PoolCfg[];
  ledger: LedgRow[];
  pKey: string;
}): AcctAuditReport {
  const { acct, campaigns, pools, ledger, pKey } = params;
  const findings: AuditFinding[] = [];

  const acctCmps = campaigns.filter((c) => c.accountId === acct.accountId);
  const acctRows = ledger.filter(
    (r) => r.accountId === acct.accountId && r.pKey === pKey
  );

  const ledgerByCmp = new Map<string, number>();
  const ivtByCmp = new Map<string, number>();
  let totalLedgerSpendMicros = 0;
  let totalIvtClawbackMicros = 0;

  for (const r of acctRows) {
    const cid = r.campaignId ?? 'unassigned';
    if (r.kind === 'IMP_SPEND' || r.kind === 'CLK_SPEND' || r.kind === 'CREDIT_DRAW') {
      const amt = Math.abs(r.deltaMicros);
      totalLedgerSpendMicros += amt;
      ledgerByCmp.set(cid, (ledgerByCmp.get(cid) ?? 0) + amt);
    } else if (r.kind === 'IVT_CLAWBACK' || r.kind === 'MANUAL_CN') {
      const amt = Math.abs(r.deltaMicros);
      totalIvtClawbackMicros += amt;
      ivtByCmp.set(cid, (ivtByCmp.get(cid) ?? 0) + amt);
    }
  }

  let totalCmpSpentMicros = 0;

  for (const c of acctCmps) {
    totalCmpSpentMicros += c.spentDayMicros;
    const ledgAmt = ledgerByCmp.get(c.campaignId) ?? 0;
    const ivtAmt = ivtByCmp.get(c.campaignId) ?? 0;

    if (c.spentDayMicros > c.dailyCapMicros * (1 + c.maxCarryPct)) {
      findings.push({
        code: 'DAILY_CAP_OVERSPEND',
        severity: 'WARN',
        accountId: acct.accountId,
        entityId: c.campaignId,
        expectedMicros: Math.floor(c.dailyCapMicros * (1 + c.maxCarryPct)),
        actualMicros: c.spentDayMicros,
        driftMicros: c.spentDayMicros - Math.floor(c.dailyCapMicros * (1 + c.maxCarryPct)),
        detail: 'spentDayMicros exceeded dailyCap plus max carry allowance',
      });
    }

    if (ivtAmt > ledgAmt && ledgAmt > 0) {
      findings.push({
        code: 'IVT_EXCEEDS_BOOKED',
        severity: 'CRITICAL',
        accountId: acct.accountId,
        entityId: c.campaignId,
        expectedMicros: ledgAmt,
        actualMicros: ivtAmt,
        driftMicros: ivtAmt - ledgAmt,
        detail: 'clawback total exceeds booked spend in period',
      });
    }

    if (c.spentLifeMicros > c.lifeCapMicros) {
      findings.push({
        code: 'LIFETIME_CAP_BREACH',
        severity: 'CRITICAL',
        accountId: acct.accountId,
        entityId: c.campaignId,
        expectedMicros: c.lifeCapMicros,
        actualMicros: c.spentLifeMicros,
        driftMicros: c.spentLifeMicros - c.lifeCapMicros,
        detail: 'spentLifeMicros exceeded lifeCapMicros',
      });
    }
  }

  for (const p of pools) {
    if (p.accountId !== acct.accountId) continue;
    let memberSum = 0;
    for (const mid of p.members) {
      const m = acctCmps.find((c) => c.campaignId === mid);
      if (m) memberSum += m.spentDayMicros;
    }

    if (memberSum !== p.poolSpentMicros) {
      findings.push({
        code: 'POOL_SPEND_DRIFT',
        severity: 'WARN',
        accountId: acct.accountId,
        entityId: p.groupId,
        expectedMicros: memberSum,
        actualMicros: p.poolSpentMicros,
        driftMicros: p.poolSpentMicros - memberSum,
        detail: 'poolSpentMicros does not match sum of member spentDayMicros',
      });
    }

    if (p.policy === 'STRICT_CUTOFF' && p.poolSpentMicros > p.poolCapMicros) {
      findings.push({
        code: 'POOL_STRICT_OVERFLOW',
        severity: 'CRITICAL',
        accountId: acct.accountId,
        entityId: p.groupId,
        expectedMicros: p.poolCapMicros,
        actualMicros: p.poolSpentMicros,
        driftMicros: p.poolSpentMicros - p.poolCapMicros,
        detail: 'strict pool exceeded poolCapMicros',
      });
    }
  }

  if (acct.billingMode === 'CREDIT_LINE' && acct.creditUsedMicros > acct.creditLimMicros) {
    findings.push({
      code: 'CREDIT_LIMIT_BREACH',
      severity: 'CRITICAL',
      accountId: acct.accountId,
      entityId: acct.accountId,
      expectedMicros: acct.creditLimMicros,
      actualMicros: acct.creditUsedMicros,
      driftMicros: acct.creditUsedMicros - acct.creditLimMicros,
      detail: 'creditUsedMicros exceeded creditLimMicros',
    });
  }

  if (acct.prepaidMicros < 0) {
    findings.push({
      code: 'NEGATIVE_PREPAID_BAL',
      severity: 'CRITICAL',
      accountId: acct.accountId,
      entityId: acct.accountId,
      expectedMicros: 0,
      actualMicros: acct.prepaidMicros,
      driftMicros: acct.prepaidMicros,
      detail: 'prepaidMicros dropped below zero',
    });
  }

  const hasCrit = findings.some((f) => f.severity === 'CRITICAL');

  return {
    accountId: acct.accountId,
    pKey,
    checkedAtIso: new Date().toISOString(),
    findings,
    totalLedgerSpendMicros,
    totalCmpSpentMicros,
    totalIvtClawbackMicros,
    healthy: !hasCrit,
  };
}