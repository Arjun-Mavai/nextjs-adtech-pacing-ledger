import { describe, it, expect, beforeEach } from 'vitest';
import { PacingLedgerStore } from '@/lib/store/mem-journal';
import {
  filterEligibleTouches,
  calcRawWeights,
  runConvAttr,
  buildCmpAttrRollup,
  DEF_ATTR_CFG,
  TouchPt,
  ConvEvt,
} from '@/lib/attribution/touch-engine';
import {
  calcRawValuation,
  estShadeFactor,
  evaluateBid,
  recalibrateSspCurve,
  SspProfile,
} from '@/lib/bidding/shade-optimizer';
import { auditAccountPeriod } from '@/lib/reconciliation/audit-runner';
import { scheduleRemitBatch, PubPartner, PubEarningLine } from '@/lib/payout/remit-scheduler';
import { simDayForecast, simPoolContention } from '@/lib/pacing/forecast-sim';
import { issueCreditNote, calcAgingBuckets, CreditNote } from '@/lib/ledger/credit-notes';
import { ingestBeaconBatch } from '@/lib/ingestion/beacon-batch';
import { buildMultiCampaignPlan, inferAccountTier } from '@/lib/governance/pacing-policy-matrix';
import { reconcileSettlementPeriod } from '@/lib/governance/settlement-reconciler';
import { calcSlot } from '@/lib/pacing/slot-calc';
import { buildPeriodInvoice } from '@/lib/settlement/fx-invoicer';

describe('extended adtech engines suite', () => {
  let store: PacingLedgerStore;

  beforeEach(() => {
    store = new PacingLedgerStore(null);
  });

  it('runs multi-touch attribution models and campaign rollups', () => {
    const base = Date.parse('2026-11-10T00:00:00.000Z');
    const touches: TouchPt[] = [
      {
        touchId: 't1',
        accountId: 'acct_alpha_01',
        campaignId: 'cmp_a_brand',
        usrHash: 'u1',
        kind: 'IMP',
        tsMs: base,
        costMicros: 1_000_000,
        slotId: 's1',
      },
      {
        touchId: 't2',
        accountId: 'acct_alpha_01',
        campaignId: 'cmp_a_retarg',
        usrHash: 'u1',
        kind: 'IMP',
        tsMs: base + 3_600_000,
        costMicros: 2_000_000,
        slotId: 's2',
      },
    ];
    const conv: ConvEvt = {
      convId: 'cv1',
      accountId: 'acct_alpha_01',
      usrHash: 'u1',
      tsMs: base + 7_200_000,
      revMicros: 50_000_000,
      ccy: 'USD',
      orderRef: 'ord_1',
    };

    const elig = filterEligibleTouches(touches, conv, {
      ...DEF_ATTR_CFG,
      preferClkOverImp: false,
    });
    expect(elig.length).toBe(2);

    const linW = calcRawWeights(elig, conv.tsMs, 'LINEAR', DEF_ATTR_CFG);
    expect(linW[0]).toBeCloseTo(0.5, 4);

    const splits = runConvAttr(conv, touches, 'LAST_TOUCH', {
      ...DEF_ATTR_CFG,
      preferClkOverImp: false,
    });
    expect(splits[0].campaignId).toBe('cmp_a_retarg');
    expect(splits[0].creditMicros).toBe(50_000_000);

    const rollup = buildCmpAttrRollup([conv], touches, 'LINEAR', {
      ...DEF_ATTR_CFG,
      preferClkOverImp: false,
    });
    expect(rollup.length).toBe(2);
  });

  it('evaluates bid shading and recalibrates SSP curves', () => {
    const ssp: SspProfile = {
      sspId: 'ssp_rubicon_mock',
      auctionType: 'FIRST_PRICE',
      takeRateBps: 1200,
      histWinRate: 0.4,
      avgClearRatio: 0.78,
      minBidMicros: 500,
    };
    const rawVal = calcRawValuation(0.02, 0.05, 20_000_000);
    expect(rawVal).toBe(20_000);

    const shade = estShadeFactor(ssp, 1.0);
    expect(shade).toBeGreaterThan(0.5);

    const acc = store.getAccount('acct_alpha_01')!;
    const cmp = store.getCampaign('cmp_a_brand')!;
    const slot = calcSlot(cmp, acc, Date.parse('2026-11-15T10:00:00.000Z'));
    const dec = evaluateBid({
      reqId: 'req_1',
      ssp,
      cmp,
      slot,
      estCtr: 0.03,
      estCvr: 0.08,
      targetCpaMicros: 50_000_000,
      floorMicros: 1_000,
    });
    expect(dec.shouldBid).toBe(true);
    expect(dec.shadedBidMicros).toBeGreaterThan(0);

    const updatedSsp = recalibrateSspCurve(ssp, [
      { bidMicros: 10_000, clearMicros: 8_000, won: true },
      { bidMicros: 12_000, clearMicros: 0, won: false },
    ]);
    expect(updatedSsp.histWinRate).toBeCloseTo(0.435, 4);
    expect(updatedSsp.histWinRate).toBeGreaterThan(ssp.histWinRate);
  });

  it('runs account reconciliation audit and schedules publisher payouts', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const report = auditAccountPeriod({
      acct: acc,
      campaigns: store.listAccountCampaigns(acc.accountId),
      pools: Array.from(store.pools.values()),
      ledger: store.ledger,
      pKey: '2026-11',
    });
    expect(report.healthy).toBe(true);

    const partners: PubPartner[] = [
      {
        partnerId: 'pub_01',
        handle: 'pub-one',
        payoutCcy: 'USD',
        terms: 'NET_30',
        rail: 'ACH',
        holdbackBps: 500,
        minPayoutMicros: 1_000_000,
        taxWithholdBps: 0,
      },
    ];
    const lines: PubEarningLine[] = [
      {
        partnerId: 'pub_01',
        pKey: '2026-11',
        grossMicros: 20_000_000,
        ivtDeductMicros: 2_000_000,
        srcCcy: 'USD',
        periodEndMs: Date.parse('2026-11-30T23:59:59.000Z'),
      },
    ];
    const batch = scheduleRemitBatch(partners, lines, 1);
    expect(batch.scheduledCount).toBe(1);
    expect(batch.items[0].netPayableMicros).toBe(17_100_000);
  });

  it('simulates day forecast, pool contention, credit notes, and batch ingestion', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const cmp = store.getCampaign('cmp_a_brand')!;
    const pool = store.getPoolForCampaign(cmp);
    const nowMs = Date.parse('2026-11-15T10:00:00.000Z');

    const fc = simDayForecast({ fl: cmp, acc, nowMs, pl: pool });
    expect(fc.hours.length).toBeGreaterThan(0);

    const pc = simPoolContention({
      pl: pool!,
      members: store.listAccountCampaigns(acc.accountId),
      acc,
      nowMs,
    });
    expect(pc.groupId).toBe('grp_alpha_q4');

    const inv = buildPeriodInvoice({
      acct: acc,
      pKey: '2026-11',
      rows: store.ledger,
      seq: 301,
    });
    store.saveInvoice(inv);

    const notes: CreditNote[] = [];
    const cnRes = issueCreditNote({
      acct: acc,
      inv,
      amtMicros: 5_000_000_000,
      reason: 'IVT_RETRO_ADJ',
      actor: 'fin_ops',
      existingNotes: notes,
      seq: 302,
    });
    notes.push(cnRes.note);
    store.putAccount(cnRes.acct);
    store.addLedgerRow(cnRes.entry);

    const aging = calcAgingBuckets(
      acc.accountId,
      Array.from(store.invoices.values()),
      notes,
      Date.parse('2026-11-20T00:00:00.000Z')
    );
    expect(aging.totalOpenMicros).toBe(92_500_000_000);

    const batchOut = ingestBeaconBatch({
      store,
      accountId: acc.accountId,
      rows: [
        {
          eventId: 'ev_b1',
          idemKey: 'idem_batch_key_001',
          accountId: acc.accountId,
          campaignId: cmp.campaignId,
          usrHash: 'u_batch',
          slotId: 'slot_1',
          priceMicros: 10_000,
          ccy: 'USD',
          tsMs: nowMs,
          isClk: false,
        },
      ],
      nowMs,
      skipSig: true,
    });
    expect(batchOut.acceptedCount).toBe(1);

    const tier = inferAccountTier(acc);
    const plan = buildMultiCampaignPlan({
      acc,
      campaigns: store.listAccountCampaigns(acc.accountId),
      pools: Array.from(store.pools.values()),
      nowMs,
      overrideTier: tier,
    });
    expect(plan.results.length).toBe(2);

    const rec = reconcileSettlementPeriod({
      acct: store.getAccount(acc.accountId)!,
      campaigns: store.listAccountCampaigns(acc.accountId),
      ledger: store.ledger,
      invoices: Array.from(store.invoices.values()),
      creditNotes: notes,
      pKey: '2026-11',
    });
    expect(rec.reconciledAtIso).toBeTruthy();
  });
});