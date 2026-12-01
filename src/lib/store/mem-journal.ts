import fs from 'fs';
import path from 'path';
import {
  AcctRec,
  CmpRow,
  FreqHit,
  IdemRec,
  InvDoc,
  LedgRow,
  PoolCfg,
} from '@/lib/types/domain';
import {
  SEED_ACCOUNTS,
  SEED_CAMPAIGNS,
  SEED_LEDGER,
  SEED_POOLS,
} from '@/lib/config/seed-data';

export class PacingLedgerStore {
  accounts = new Map<string, AcctRec>();
  campaigns = new Map<string, CmpRow>();
  pools = new Map<string, PoolCfg>();
  ledger: LedgRow[] = [];
  invoices = new Map<string, InvDoc>();
  idemCache = new Map<string, IdemRec>();
  freqHits = new Map<string, FreqHit>();
  private seq = 100;
  private journalPath: string | null;

  constructor(journalPath: string | null = null) {
    this.journalPath = journalPath;
    this.resetToSeed();
  }

  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  resetToSeed(): void {
    this.accounts.clear();
    this.campaigns.clear();
    this.pools.clear();
    this.invoices.clear();
    this.idemCache.clear();
    this.freqHits.clear();
    this.ledger = [];
    this.seq = 100;

    for (const a of SEED_ACCOUNTS) {
      this.accounts.set(a.accountId, { ...a });
    }
    for (const c of SEED_CAMPAIGNS) {
      this.campaigns.set(c.campaignId, {
        ...c,
        hrWeights: [...c.hrWeights],
      });
    }
    for (const p of SEED_POOLS) {
      this.pools.set(p.groupId, {
        ...p,
        members: [...p.members],
      });
    }
    for (const l of SEED_LEDGER) {
      this.ledger.push({ ...l });
    }
  }

  appendJournal(eventType: string, payload: unknown): void {
    if (!this.journalPath) return;
    const dir = path.dirname(this.journalPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      eventType,
      payload,
    });
    fs.appendFileSync(this.journalPath, `${line}\n`, 'utf8');
  }

  getAccount(accountId: string): AcctRec | undefined {
    return this.accounts.get(accountId);
  }

  putAccount(acct: AcctRec): void {
    this.accounts.set(acct.accountId, { ...acct });
  }

  getCampaign(campaignId: string): CmpRow | undefined {
    return this.campaigns.get(campaignId);
  }

  putCampaign(cmp: CmpRow): void {
    this.campaigns.set(cmp.campaignId, {
      ...cmp,
      hrWeights: [...cmp.hrWeights],
    });
  }

  listAccountCampaigns(accountId: string): CmpRow[] {
    const out: CmpRow[] = [];
    for (const c of this.campaigns.values()) {
      if (c.accountId === accountId) out.push(c);
    }
    return out;
  }

  getPoolForCampaign(cmp: CmpRow): PoolCfg | null {
    if (!cmp.groupId) return null;
    return this.pools.get(cmp.groupId) ?? null;
  }

  recordFreqHit(campaignId: string, usrHash: string, nowMs: number): void {
    const k = `${campaignId}:${usrHash}`;
    const cur = this.freqHits.get(k);
    if (!cur) {
      this.freqHits.set(k, { campaignId, usrHash, hitsMs: [nowMs] });
      return;
    }
    cur.hitsMs.push(nowMs);
  }

  addLedgerRow(row: LedgRow): void {
    this.ledger.push({ ...row });
    this.appendJournal('LEDGER_ROW', row);
  }

  saveInvoice(doc: InvDoc): void {
    this.invoices.set(doc.invoiceId, doc);
    this.appendJournal('INVOICE', doc);
  }
}

const g = globalThis as unknown as { __adtechStore?: PacingLedgerStore };

export function getStore(): PacingLedgerStore {
  if (!g.__adtechStore) {
    g.__adtechStore = new PacingLedgerStore(null);
  }
  return g.__adtechStore;
}