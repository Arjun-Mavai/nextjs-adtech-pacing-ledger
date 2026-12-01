import { describe, it, expect, beforeEach } from 'vitest';
import { PacingLedgerStore } from '@/lib/store/mem-journal';
import { calcSlot, effCap, rollDay } from '@/lib/pacing/slot-calc';
import { postSpend, applyClawback, periodSummary } from '@/lib/ledger/bkt-ledger';
import { runImpGuard, signBody } from '@/lib/ingestion/imp-guard';
import { buildPeriodInvoice } from '@/lib/settlement/fx-invoicer';

describe('adtech pacing ledger baseline', () => {
  let store: PacingLedgerStore;

  beforeEach(() => {
    store = new PacingLedgerStore(null);
  });

  it('computes v2 weighted slot allocation within pool headroom', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const cmp = store.getCampaign('cmp_a_brand')!;
    const pool = store.getPoolForCampaign(cmp);
    const nowMs = Date.parse('2026-11-15T12:00:00.000Z');

    const out = calcSlot(cmp, acc, nowMs, pool);
    expect(out.ver).toBe('v2');
    expect(out.canBid).toBe(true);
    expect(out.effCapMicros).toBe(effCap(cmp));
    expect(out.remDayMicros).toBeGreaterThan(0);
    expect(out.qNextMicros).toBeGreaterThan(0);
  });

  it('rolls unspent daily budget into carryOver capped by maxCarryPct', () => {
    const cmp = store.getCampaign('cmp_a_brand')!;
    const { carryOut, next } = rollDay(cmp);
    expect(carryOut).toBe(15_000_000_000);
    expect(next.spentDayMicros).toBe(0);
    expect(next.carryMicros).toBe(15_000_000_000);
  });

  it('posts spend against prepaid first on hybrid account and records ledger', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const res = postSpend(
      acc,
      'cmp_a_brand',
      5_000_000_000,
      false,
      'ev_test_1',
      '2026-11',
      store.nextSeq()
    );
    expect(res.entry.bkt).toBe('PREPAID');
    expect(res.acct.prepaidMicros).toBe(acc.prepaidMicros - 5_000_000_000);
  });

  it('applies IVT clawback and updates period summary', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const res = applyClawback(
      acc,
      {
        clawbackId: 'cb_001',
        accountId: acc.accountId,
        campaignId: 'cmp_a_brand',
        pKey: '2026-11',
        evIds: ['ev_1', 'ev_2'],
        clawAmtMicros: 2_500_000_000,
        code: 'SIVT_BOT_CLUSTER',
        srcBucket: 'PREPAID',
        issuedIso: '2026-11-16T00:00:00.000Z',
      },
      store.ledger,
      store.nextSeq()
    );
    store.addLedgerRow(res.entry);
    const sum = periodSummary(store.ledger, acc.accountId, '2026-11');
    expect(sum.ivtCreditMicros).toBe(2_500_000_000);
    expect(sum.netSpendMicros).toBe(sum.grossSpendMicros - 2_500_000_000);
  });

  it('validates HMAC signature and idempotency guard on impression', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const cmp = store.getCampaign('cmp_a_brand')!;
    const nowMs = Date.now();
    const payload = {
      eventId: 'ev_100',
      idemKey: 'idem_key_valid_001',
      accountId: acc.accountId,
      campaignId: cmp.campaignId,
      usrHash: 'usr_abc',
      slotId: 'slot_top',
      priceMicros: 2_000,
      ccy: 'USD' as const,
      tsMs: nowMs,
      isClk: false,
    };
    const raw = JSON.stringify(payload);
    const sig = signBody(raw, acc.whSecret);

    const check = runImpGuard({
      payload,
      rawBody: raw,
      sigHeader: `sha256=${sig}`,
      acct: acc,
      cmp,
      idemMap: store.idemCache,
      freqMap: store.freqHits,
      nowMs,
    });
    expect(check.ok).toBe(true);
    expect(check.code).toBe('OK');
  });

  it('builds multi-currency settlement invoice for period', () => {
    const acc = store.getAccount('acct_alpha_01')!;
    const doc = buildPeriodInvoice({
      acct: acc,
      pKey: '2026-11',
      rows: store.ledger,
      targetCcy: 'EUR',
      seq: store.nextSeq(),
    });
    expect(doc.ccy).toBe('EUR');
    expect(doc.lines.length).toBe(2);
    expect(doc.dueMicros).toBeGreaterThan(0);
  });
});