import { describe, it, expect, beforeEach } from 'vitest';
import { PacingLedgerStore } from '@/lib/store/mem-journal';
import {
  calcSlot,
  effCap,
  reconcileCapDelta,
  rollDay,
  v1Ratio,
  v2Ratio,
} from '@/lib/pacing/slot-calc';
import {
  pickFundingBkt,
  postSpend,
  applyClawback,
  sumBookedSpend,
  periodSummary,
} from '@/lib/ledger/bkt-ledger';
import {
  runImpGuard,
  signBody,
  verifyHmac,
  checkFreqCap,
} from '@/lib/ingestion/imp-guard';
import { buildPeriodInvoice, getCrossRate, convMicros } from '@/lib/settlement/fx-invoicer';
import { STD_WEIGHTS_24 } from '@/lib/config/seed-data';

describe('pacing, ledger, guard, and invoicing suite', () => {
  let store: PacingLedgerStore;

  beforeEach(() => {
    store = new PacingLedgerStore(null);
  });

  it('reconciles mid-day cap increase and re-activates capped campaign', () => {
    const cmp = { ...store.getCampaign('cmp_a_retarg')!, state: 'CAPPED' as const };
    const res = reconcileCapDelta(cmp, {
      campaignId: cmp.campaignId,
      accountId: cmp.accountId,
      newDailyMicros: 90_000_000_000,
      actor: 'ops_user',
      note: 'raise_cap',
      effMs: Date.parse('2026-11-15T14:00:00.000Z'),
    });
    expect(res.deltaMicros).toBe(30_000_000_000);
    expect(res.flipped).toBe(true);
    expect(res.next.state).toBe('LIVE');
  });

  it('throws when newDailyMicros is negative or exceeds newLifeMicros', () => {
    const cmp = store.getCampaign('cmp_a_brand')!;
    expect(() =>
      reconcileCapDelta(cmp, {
        campaignId: cmp.campaignId,
        accountId: cmp.accountId,
        newDailyMicros: -10,
        actor: 'ops_user',
        note: 'neg',
        effMs: Date.now(),
      })
    ).toThrow();

    expect(() =>
      reconcileCapDelta(cmp, {
        campaignId: cmp.campaignId,
        accountId: cmp.accountId,
        newDailyMicros: 500_000,
        newLifeMicros: 100_000,
        actor: 'ops_user',
        note: 'life_lt_daily',
        effMs: Date.now(),
      })
    ).toThrow();
  });

  it('computes v1 and v2 pacing curve ratios across day hours', () => {
    expect(v1Ratio(0, 'EVEN')).toBeCloseTo(1 / 24, 6);
    expect(v1Ratio(23, 'EVEN')).toBeCloseTo(1.0, 6);
    expect(v1Ratio(5, 'ASAP')).toBe(1.0);
    expect(v2Ratio(11, STD_WEIGHTS_24)).toBeGreaterThan(0.3);
    expect(v2Ratio(23, STD_WEIGHTS_24)).toBeCloseTo(1.0, 4);
  });

  it('selects funding bucket across prepaid, credit line, and hybrid modes', () => {
    const prepaidAcct = store.getAccount('acct_beta_02')!;
    expect(pickFundingBkt(prepaidAcct, 10_000_000_000)).toBe('PREPAID');
    expect(() => pickFundingBkt(prepaidAcct, 999_000_000_000)).toThrow(
      'insufficient_prepaid_balance'
    );

    const creditAcct = store.getAccount('acct_gamma_03')!;
    expect(pickFundingBkt(creditAcct, 50_000_000_000)).toBe('CREDIT_LINE');
  });

  it('blocks spend on suspended accounts and sums booked spend per period', () => {
    const susp = store.getAccount('acct_delta_04')!;
    expect(() =>
      postSpend(susp, 'cmp_x', 1_000_000, false, 'ev_s1', '2026-11', 1)
    ).toThrow('account_blocked_SUSPENDED');

    const booked = sumBookedSpend(store.ledger, 'acct_alpha_01', 'cmp_a_brand', '2026-11');
    expect(booked).toBe(42_500_000_000);
  });

  it('rejects duplicate clawbacks with same clawbackId', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const req = {
      clawbackId: 'cb_dup_test',
      accountId: acc.accountId,
      campaignId: 'cmp_a_brand',
      pKey: '2026-11',
      evIds: ['e1'],
      clawAmtMicros: 1_000_000_000,
      code: 'DUP_BEACON' as const,
      srcBucket: 'PREPAID' as const,
      issuedIso: '2026-11-16T01:00:00.000Z',
    };

    const first = applyClawback(acc, req, store.ledger, store.nextSeq());
    store.addLedgerRow(first.entry);

    expect(() =>
      applyClawback(first.acct, req, store.ledger, store.nextSeq())
    ).toThrow('duplicate_clawback_ref');
  });

  it('verifies HMAC signatures, replays idempotent keys, and enforces freq caps', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const cmp = store.getCampaign('cmp_a_brand')!;
    const nowMs = Date.now();
    const payload = {
      eventId: 'ev_guard_1',
      idemKey: 'idem_guard_key_99',
      accountId: acc.accountId,
      campaignId: cmp.campaignId,
      usrHash: 'usr_99',
      slotId: 'slot_banner',
      priceMicros: 5_000,
      ccy: 'USD' as const,
      tsMs: nowMs,
      isClk: false,
    };
    const raw = JSON.stringify(payload);
    const sig = signBody(raw, acc.whSecret);
    expect(verifyHmac(raw, sig, acc.whSecret)).toBe(true);
    expect(verifyHmac(raw, 'bad_sig', acc.whSecret)).toBe(false);

    const first = runImpGuard({
      payload,
      rawBody: raw,
      sigHeader: sig,
      acct: acc,
      cmp,
      idemMap: store.idemCache,
      freqMap: store.freqHits,
      nowMs,
    });
    expect(first.ok).toBe(true);

    store.idemCache.set(payload.idemKey, {
      idemKey: payload.idemKey,
      payloadHash: first.payloadHash ?? '',
      statusCode: 201,
      responseBody: { accepted: true },
      createdMs: nowMs,
    });

    const replay = runImpGuard({
      payload,
      rawBody: raw,
      sigHeader: sig,
      acct: acc,
      cmp,
      idemMap: store.idemCache,
      freqMap: store.freqHits,
      nowMs,
    });
    expect(replay.code).toBe('IDEM_REPLAY');

    const freqCheck = checkFreqCap(
      { campaignId: cmp.campaignId, usrHash: 'usr_99', hitsMs: [nowMs, nowMs, nowMs, nowMs, nowMs] },
      5,
      nowMs
    );
    expect(freqCheck.allowed).toBe(false);
  });

  it('handles JPY whole-unit micro rounding and period summaries', () => {
    const rate = getCrossRate('USD', 'JPY', 0);
    expect(rate).toBeGreaterThan(100);
    const jpyMicros = convMicros(1_500_000, rate, 'JPY');
    expect(jpyMicros % 1_000_000).toBe(0);

    const sum = periodSummary(store.ledger, 'acct_alpha_01', '2026-11');
    expect(sum.grossSpendMicros).toBe(97_500_000_000);
    expect(sum.netSpendMicros).toBe(97_500_000_000);

    const inv = buildPeriodInvoice({
      acct: store.getAccount('acct_alpha_01')!,
      pKey: '2026-11',
      rows: store.ledger,
      seq: 201,
    });
    expect(inv.dueMicros).toBe(97_500_000_000);
    expect(effCap(store.getCampaign('cmp_a_brand')!)).toBeGreaterThan(0);
    expect(rollDay(store.getCampaign('cmp_a_brand')!).carryOut).toBe(15_000_000_000);
    expect(calcSlot(store.getCampaign('cmp_a_brand')!, store.getAccount('acct_alpha_01')!, Date.parse('2026-11-15T09:00:00.000Z')).canBid).toBe(true);
  });
});