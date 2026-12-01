import { describe, it, expect, beforeEach } from 'vitest';
import { PacingLedgerStore } from '@/lib/store/mem-journal';
import {
  runFullAcctDiagnostic,
  runBatchDiagnostics,
  calcHealthScore,
} from '@/lib/governance/pacing-audit-matrix';
import {
  evaluateCampaignPolicy,
  simulateModeSwitch,
} from '@/lib/governance/pacing-policy-matrix';
import {
  planQuotaRebalance,
  buildDriftSeries,
  summarizeFleetHealth,
} from '@/lib/governance/quota-rebalancer';
import { calcSlot } from '@/lib/pacing/slot-calc';
import { buildPeriodInvoice } from '@/lib/settlement/fx-invoicer';
import { issueCreditNote, CreditNote } from '@/lib/ledger/credit-notes';
import { detectAccountAnomalies, filterHighRiskAccounts } from '@/lib/governance/spend-anomaly-detector';
import { buildAccountSnapshot, rollupByCurrency } from '@/lib/governance/ledger-snapshot-export';

describe('governance diagnostics and policy matrix suite', () => {
  let store: PacingLedgerStore;

  beforeEach(() => {
    store = new PacingLedgerStore(null);
  });

  it('evaluates campaign policy rules across tiers and simulates mode switches', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const cmp = store.getCampaign('cmp_a_brand')!;
    const nowMs = Date.parse('2026-11-15T10:00:00.000Z');
    const slot = calcSlot(cmp, acc, nowMs, null);

    const res = evaluateCampaignPolicy({
      fl: cmp,
      acc,
      slot,
      tier: 'ENTERPRISE_GUARDED',
    });
    expect(res.tier).toBe('ENTERPRISE_GUARDED');
    expect(res.reserveHeldMicros).toBeGreaterThan(0);

    const sim = simulateModeSwitch(cmp, acc, nowMs, 'EVEN');
    expect(sim.before.campaignId).toBe(cmp.campaignId);
    expect(sim.after.campaignId).toBe(cmp.campaignId);
  });

  it('builds full account diagnostic with health score and settlement check', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const nowMs = Date.parse('2026-11-15T10:00:00.000Z');
    const inv = buildPeriodInvoice({
      acct: acc,
      pKey: '2026-11',
      rows: store.ledger,
      seq: 401,
    });
    store.saveInvoice(inv);

    const notes: CreditNote[] = [];
    const diag = runFullAcctDiagnostic({
      acct: acc,
      campaigns: store.listAccountCampaigns(acc.accountId),
      pools: Array.from(store.pools.values()),
      ledger: store.ledger,
      invoices: Array.from(store.invoices.values()),
      creditNotes: notes,
      pKey: '2026-11',
      nowMs,
    });

    expect(diag.accountId).toBe('acct_alpha_01');
    expect(diag.campaigns.length).toBe(2);
    expect(diag.settlement.matched).toBe(true);
    expect(diag.healthScore).toBeGreaterThanOrEqual(70);
  });

  it('tracks credit note issuance, quota rebalancing, and batch diagnostics', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const inv = buildPeriodInvoice({
      acct: acc,
      pKey: '2026-11',
      rows: store.ledger,
      seq: 501,
    });
    store.saveInvoice(inv);

    const notes: CreditNote[] = [];
    const cn = issueCreditNote({
      acct: acc,
      inv,
      amtMicros: 2_500_000_000,
      reason: 'BILLING_DISPUTE_SETTLE',
      actor: 'ops_lead',
      existingNotes: notes,
      seq: 502,
    });
    notes.push(cn.note);
    store.putAccount(cn.acct);
    store.addLedgerRow(cn.entry);

    const batch = runBatchDiagnostics({
      accounts: Array.from(store.accounts.values()),
      campaigns: Array.from(store.campaigns.values()),
      pools: Array.from(store.pools.values()),
      ledger: store.ledger,
      invoices: Array.from(store.invoices.values()),
      creditNotes: notes,
      pKey: '2026-11',
      nowMs: Date.parse('2026-11-15T12:00:00.000Z'),
    });

    expect(batch.evaluatedAccounts).toBe(4);
    expect(batch.totalGrossMicros).toBeGreaterThan(0);

    const pool = store.getPoolForCampaign(store.getCampaign('cmp_a_brand')!);
    const plan = planQuotaRebalance({
      acc: store.getAccount('acct_alpha_01')!,
      campaigns: store.listAccountCampaigns('acct_alpha_01'),
      pl: pool,
      nowMs: Date.parse('2026-11-15T12:00:00.000Z'),
    });
    expect(plan.candidates.length).toBe(2);

    const drift = buildDriftSeries({
      fl: store.getCampaign('cmp_a_brand')!,
      acc: store.getAccount('acct_alpha_01')!,
      dayStartMs: Date.parse('2026-11-15T00:00:00.000Z'),
      hourlyActuals: { 12: 42_500_000_000 },
    });
    expect(drift.samples.length).toBe(24);

    const fleet = summarizeFleetHealth([plan]);
    expect(fleet.accountCount).toBe(1);

    const lowScore = calcHealthScore({
      acct: store.getAccount('acct_delta_04')!,
      mismatchCount: 1,
      violationCount: 2,
      blockedCampaigns: 1,
      totalCampaigns: 1,
    });
    expect(lowScore).toBeLessThan(50);
  });

it('runs anomaly detection and snapshot currency rollups', () => {
    const acc = store.getAccount('acct_gamma_03')!;
    const report = detectAccountAnomalies({
      acc,
      campaigns: store.listAccountCampaigns(acc.accountId),
      ledger: store.ledger,
      pKey: '2026-11',
      nowMs: Date.parse('2026-11-15T12:00:00.000Z'),
    });
    expect(report.accountId).toBe('acct_gamma_03');
    expect(report.campaignProfiles.length).toBe(1);

    const highRisk = filterHighRiskAccounts([report], 50);
    expect(Array.isArray(highRisk)).toBe(true);

    const snap = buildAccountSnapshot({
      acct: store.getAccount('acct_alpha_01')!,
      campaigns: store.listAccountCampaigns('acct_alpha_01'),
      pools: Array.from(store.pools.values()),
      ledger: store.ledger,
      invoices: [],
      creditNotes: [],
      pKey: '2026-11',
    });
    expect(snap.version).toBe('1.0.0');

    const ccyRollup = rollupByCurrency(Array.from(store.accounts.values()));
    expect(ccyRollup.length).toBe(4);
  });
  
});