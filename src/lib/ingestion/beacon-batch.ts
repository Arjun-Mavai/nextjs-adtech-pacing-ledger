import { ImpPayload } from '@/lib/types/domain';
import { PacingLedgerStore } from '@/lib/store/mem-journal';
import { runImpGuard } from '@/lib/ingestion/imp-guard';
import { postSpend } from '@/lib/ledger/bkt-ledger';

export interface BatchRowRes {
  eventId: string;
  idemKey: string;
  status: 'ACCEPTED' | 'REPLAYED' | 'REJECTED';
  code: string;
  entryId?: string;
}

export interface BatchIngestOut {
  accountId: string;
  totalRows: number;
  acceptedCount: number;
  replayedCount: number;
  rejectedCount: number;
  totalBookedMicros: number;
  results: BatchRowRes[];
}

export function ingestBeaconBatch(params: {
  store: PacingLedgerStore;
  accountId: string;
  rows: ImpPayload[];
  nowMs: number;
  skipSig?: boolean;
}): BatchIngestOut {
  const { store, accountId, rows, nowMs, skipSig = true } = params;
  const results: BatchRowRes[] = [];
  let acceptedCount = 0;
  let replayedCount = 0;
  let rejectedCount = 0;
  let totalBookedMicros = 0;

  for (const row of rows) {
    const acc = store.getAccount(accountId);
    if (!acc) {
      rejectedCount += 1;
      results.push({
        eventId: row.eventId,
        idemKey: row.idemKey,
        status: 'REJECTED',
        code: 'ACCT_NOT_FOUND',
      });
      continue;
    }

    const cmp = store.getCampaign(row.campaignId);
    if (!cmp || cmp.accountId !== accountId) {
      rejectedCount += 1;
      results.push({
        eventId: row.eventId,
        idemKey: row.idemKey,
        status: 'REJECTED',
        code: 'CMP_NOT_FOUND',
      });
      continue;
    }

    const guard = runImpGuard({
      payload: { ...row, accountId },
      rawBody: JSON.stringify(row),
      sigHeader: null,
      acct: acc,
      cmp,
      idemMap: store.idemCache,
      freqMap: store.freqHits,
      nowMs,
      skipSig,
    });

    if (guard.code === 'IDEM_REPLAY') {
      replayedCount += 1;
      results.push({
        eventId: row.eventId,
        idemKey: row.idemKey,
        status: 'REPLAYED',
        code: 'IDEM_REPLAY',
      });
      continue;
    }

    if (!guard.ok) {
      rejectedCount += 1;
      results.push({
        eventId: row.eventId,
        idemKey: row.idemKey,
        status: 'REJECTED',
        code: guard.code,
      });
      continue;
    }

    const pKey = new Date(row.tsMs).toISOString().slice(0, 7);

    try {
      const spend = postSpend(
        acc,
        cmp.campaignId,
        row.priceMicros,
        row.isClk,
        row.eventId,
        pKey,
        store.nextSeq()
      );

      store.putAccount(spend.acct);
      store.addLedgerRow(spend.entry);

      const nextCmp = {
        ...cmp,
        spentDayMicros: cmp.spentDayMicros + row.priceMicros,
        spentLifeMicros: cmp.spentLifeMicros + row.priceMicros,
      };
      store.putCampaign(nextCmp);

      const pool = store.getPoolForCampaign(nextCmp);
      if (pool) {
        pool.poolSpentMicros += row.priceMicros;
      }

      store.recordFreqHit(cmp.campaignId, row.usrHash, nowMs);

      store.idemCache.set(row.idemKey, {
        idemKey: row.idemKey,
        payloadHash: guard.payloadHash ?? '',
        statusCode: 201,
        responseBody: { accepted: true, entryId: spend.entry.entryId },
        createdMs: nowMs,
      });

      acceptedCount += 1;
      totalBookedMicros += row.priceMicros;
      results.push({
        eventId: row.eventId,
        idemKey: row.idemKey,
        status: 'ACCEPTED',
        code: 'OK',
        entryId: spend.entry.entryId,
      });
    } catch (err) {
      rejectedCount += 1;
      results.push({
        eventId: row.eventId,
        idemKey: row.idemKey,
        status: 'REJECTED',
        code: err instanceof Error ? err.message : 'SPEND_ERR',
      });
    }
  }

  return {
    accountId,
    totalRows: rows.length,
    acceptedCount,
    replayedCount,
    rejectedCount,
    totalBookedMicros,
    results,
  };
}