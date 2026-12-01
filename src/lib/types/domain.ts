export type CurrencyCode = 'USD' | 'EUR' | 'GBP' | 'INR' | 'JPY';
export type BillingMode = 'PREPAID' | 'CREDIT_LINE' | 'HYBRID';
export type AcctStatus = 'ACTIVE' | 'THROTTLED' | 'SUSPENDED' | 'CLOSED';
export type PacingMode = 'EVEN' | 'ASAP' | 'FRONTLOADED_V1' | 'WEIGHTED_V2';
export type CmpState = 'DRAFT' | 'LIVE' | 'PAUSED' | 'CAPPED' | 'ENDED';
export type LedgBucket = 'PREPAID' | 'CREDIT_LINE' | 'ESCROW_HOLD' | 'IVT_RESERVE';

export type LedgKind =
  | 'IMP_SPEND'
  | 'CLK_SPEND'
  | 'TOPUP'
  | 'CREDIT_DRAW'
  | 'IVT_CLAWBACK'
  | 'FX_ADJ'
  | 'INV_SETTLE'
  | 'MANUAL_CN';

export type IvtCode =
  | 'SIVT_BOT_CLUSTER'
  | 'GIVT_DC_IP'
  | 'DUP_BEACON'
  | 'STALE_CLK'
  | 'SPOOF_BUNDLE';

export interface AcctRec {
  accountId: string;
  orgHandle: string;
  contactEmail: string;
  currency: CurrencyCode;
  billingMode: BillingMode;
  status: AcctStatus;
  prepaidMicros: number;
  creditLimMicros: number;
  creditUsedMicros: number;
  ivtResMicros: number;
  whSecret: string;
  useV1Curve: boolean;
  tzOffMin: number;
  fxMarginBps: number;
  createdAt: string;
}

export interface CmpRow {
  campaignId: string;
  accountId: string;
  groupId: string | null;
  title: string;
  state: CmpState;
  pMode: PacingMode;
  dailyCapMicros: number;
  lifeCapMicros: number;
  spentDayMicros: number;
  spentLifeMicros: number;
  carryMicros: number;
  maxCarryPct: number;
  floorMicros: number;
  fCap24h: number;
  startMs: number;
  endMs: number;
  lastEditMs: number | null;
  prevCapMicros: number | null;
  hrWeights: number[];
}

export interface PoolCfg {
  groupId: string;
  accountId: string;
  poolCapMicros: number;
  poolSpentMicros: number;
  members: string[];
  policy: 'STRICT_CUTOFF' | 'PROP_BORROW';
}

export interface SlotOut {
  campaignId: string;
  accountId: string;
  hrUtc: number;
  hrLocal: number;
  dailyCapMicros: number;
  effCapMicros: number;
  spentDayMicros: number;
  remDayMicros: number;
  tgtSpendMicros: number;
  drftMicros: number;
  qNextMicros: number;
  thrFactor: number;
  canBid: boolean;
  ver: 'v1' | 'v2';
  tsIso: string;
}

export interface CapEditIn {
  campaignId: string;
  accountId: string;
  newDailyMicros: number;
  newLifeMicros?: number;
  actor: string;
  note: string;
  effMs: number;
}

export interface ImpPayload {
  eventId: string;
  idemKey: string;
  accountId: string;
  campaignId: string;
  usrHash: string;
  slotId: string;
  priceMicros: number;
  ccy: CurrencyCode;
  tsMs: number;
  isClk: boolean;
  tags?: Record<string, string | number | boolean>;
}

export interface ClawReq {
  clawbackId: string;
  accountId: string;
  campaignId: string;
  pKey: string;
  evIds: string[];
  clawAmtMicros: number;
  code: IvtCode;
  srcBucket?: LedgBucket;
  issuedIso: string;
}

export interface LedgRow {
  entryId: string;
  accountId: string;
  campaignId: string | null;
  kind: LedgKind;
  bkt: LedgBucket;
  deltaMicros: number;
  balAfterMicros: number;
  ccy: CurrencyCode;
  txRef: string;
  pKey: string;
  tsIso: string;
  meta?: Record<string, string | number | boolean>;
}

export interface InvLine {
  lineId: string;
  campaignId: string;
  grossMicros: number;
  ivtMicros: number;
  netMicros: number;
  srcCcy: CurrencyCode;
  dstCcy: CurrencyCode;
  fxUsed: number;
  convNetMicros: number;
}

export interface InvDoc {
  invoiceId: string;
  accountId: string;
  pKey: string;
  ccy: CurrencyCode;
  lines: InvLine[];
  subMicros: number;
  ivtTotalMicros: number;
  fxDiffMicros: number;
  dueMicros: number;
  status: 'DRAFT' | 'ISSUED' | 'SETTLED' | 'VOID';
  genIso: string;
}

export interface FreqHit {
  usrHash: string;
  campaignId: string;
  hitsMs: number[];
}

export interface IdemRec {
  idemKey: string;
  payloadHash: string;
  statusCode: number;
  responseBody: Record<string, unknown>;
  createdMs: number;
}