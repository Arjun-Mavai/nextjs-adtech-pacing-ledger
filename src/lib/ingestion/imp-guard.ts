import crypto from 'crypto';
import {
  AcctRec,
  CmpRow,
  FreqHit,
  IdemRec,
  ImpPayload,
} from '@/lib/types/domain';

const DAY_MS = 86_400_000;
const MIN_IDEM_LEN = 8;
const MAX_SKEW_MS = 300_000;

export interface GuardCheckOut {
  ok: boolean;
  code:
    | 'OK'
    | 'INVALID_SIG'
    | 'BAD_IDEM_KEY'
    | 'IDEM_REPLAY'
    | 'IDEM_CONFLICT'
    | 'STALE_TS'
    | 'FLOOR_BREACH'
    | 'FREQ_CAPPED'
    | 'ACCT_INACTIVE'
    | 'CMP_NOT_LIVE';
  cached?: IdemRec;
  payloadHash?: string;
}

export function canonStr(val: unknown): string {
  if (val === null || val === undefined) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((x) => canonStr(x)).join(',')}]`;
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(obj[k])}`).join(',')}}`;
}

export function hashPayload(p: ImpPayload): string {
  const raw = canonStr({
    eventId: p.eventId,
    accountId: p.accountId,
    campaignId: p.campaignId,
    usrHash: p.usrHash,
    slotId: p.slotId,
    priceMicros: p.priceMicros,
    ccy: p.ccy,
    tsMs: p.tsMs,
    isClk: p.isClk,
    tags: p.tags ?? {},
  });
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export function signBody(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifyHmac(
  rawBody: string,
  sigHeader: string | null | undefined,
  secret: string
): boolean {
  if (!sigHeader || !secret) return false;
  const cleanSig = sigHeader.startsWith('sha256=')
    ? sigHeader.slice(7)
    : sigHeader;
  const expected = signBody(rawBody, secret);
  if (cleanSig.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(
      Buffer.from(cleanSig, 'utf8'),
      Buffer.from(expected, 'utf8')
    );
  } catch {
    return false;
  }
}

export function pruneFreqHits(hitsMs: number[], nowMs: number): number[] {
  const cutoff = nowMs - DAY_MS;
  return hitsMs.filter((t) => t >= cutoff && t <= nowMs);
}

export function checkFreqCap(
  rec: FreqHit | undefined,
  cap24h: number,
  nowMs: number
): { allowed: boolean; count24h: number } {
  if (cap24h <= 0) return { allowed: true, count24h: 0 };
  if (!rec) return { allowed: true, count24h: 0 };
  const active = pruneFreqHits(rec.hitsMs, nowMs);
  return {
    allowed: active.length < cap24h,
    count24h: active.length,
  };
}

export function runImpGuard(params: {
  payload: ImpPayload;
  rawBody: string;
  sigHeader?: string | null;
  acct: AcctRec;
  cmp: CmpRow;
  idemMap: Map<string, IdemRec>;
  freqMap: Map<string, FreqHit>;
  nowMs: number;
  skipSig?: boolean;
}): GuardCheckOut {
  const {
    payload,
    rawBody,
    sigHeader,
    acct,
    cmp,
    idemMap,
    freqMap,
    nowMs,
    skipSig,
  } = params;

  if (!skipSig && !verifyHmac(rawBody, sigHeader, acct.whSecret)) {
    return { ok: false, code: 'INVALID_SIG' };
  }

  if (!payload.idemKey || payload.idemKey.trim().length < MIN_IDEM_LEN) {
    return { ok: false, code: 'BAD_IDEM_KEY' };
  }

  const pHash = hashPayload(payload);
  const existing = idemMap.get(payload.idemKey);
  if (existing) {
    if (existing.payloadHash === pHash) {
      return {
        ok: true,
        code: 'IDEM_REPLAY',
        cached: existing,
        payloadHash: pHash,
      };
    }
    return { ok: false, code: 'IDEM_CONFLICT', payloadHash: pHash };
  }

  if (Math.abs(nowMs - payload.tsMs) > MAX_SKEW_MS) {
    return { ok: false, code: 'STALE_TS', payloadHash: pHash };
  }

  if (acct.status === 'SUSPENDED' || acct.status === 'CLOSED') {
    return { ok: false, code: 'ACCT_INACTIVE', payloadHash: pHash };
  }

  if (cmp.state !== 'LIVE') {
    return { ok: false, code: 'CMP_NOT_LIVE', payloadHash: pHash };
  }

  if (payload.priceMicros < cmp.floorMicros) {
    return { ok: false, code: 'FLOOR_BREACH', payloadHash: pHash };
  }

  const fKey = `${payload.campaignId}:${payload.usrHash}`;
  const fRes = checkFreqCap(freqMap.get(fKey), cmp.fCap24h, nowMs);
  if (!fRes.allowed) {
    return { ok: false, code: 'FREQ_CAPPED', payloadHash: pHash };
  }

  return { ok: true, code: 'OK', payloadHash: pHash };
}