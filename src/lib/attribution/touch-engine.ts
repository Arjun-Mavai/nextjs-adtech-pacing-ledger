import { CurrencyCode } from '@/lib/types/domain';

export type AttrModel = 'LAST_TOUCH' | 'FIRST_TOUCH' | 'LINEAR' | 'TIME_DECAY' | 'U_SHAPED';

export interface TouchPt {
  touchId: string;
  accountId: string;
  campaignId: string;
  usrHash: string;
  kind: 'IMP' | 'CLK';
  tsMs: number;
  costMicros: number;
  slotId: string;
  deviceGrp?: string;
}

export interface ConvEvt {
  convId: string;
  accountId: string;
  usrHash: string;
  tsMs: number;
  revMicros: number;
  ccy: CurrencyCode;
  orderRef: string;
}

export interface AttrWinCfg {
  clkWinMs: number;
  impWinMs: number;
  halfLifeMs: number;
  minWeight: number;
  preferClkOverImp: boolean;
}

export interface AttrSplit {
  convId: string;
  touchId: string;
  campaignId: string;
  kind: 'IMP' | 'CLK';
  weight: number;
  creditMicros: number;
  lagMs: number;
}

export interface CmpAttrRollup {
  campaignId: string;
  convCount: number;
  fracConv: number;
  attrRevMicros: number;
  totalCostMicros: number;
  roas: number;
  cpaMicros: number;
  clkSharePct: number;
}

export const DEF_ATTR_CFG: AttrWinCfg = {
  clkWinMs: 30 * 86_400_000,
  impWinMs: 7 * 86_400_000,
  halfLifeMs: 7 * 86_400_000,
  minWeight: 0.0001,
  preferClkOverImp: true,
};

export function filterEligibleTouches(
  touches: TouchPt[],
  conv: ConvEvt,
  cfg: AttrWinCfg = DEF_ATTR_CFG
): TouchPt[] {
  const out: TouchPt[] = [];
  for (const t of touches) {
    if (t.accountId !== conv.accountId) continue;
    if (t.usrHash !== conv.usrHash) continue;
    if (t.tsMs > conv.tsMs) continue;

    const lag = conv.tsMs - t.tsMs;
    const maxWin = t.kind === 'CLK' ? cfg.clkWinMs : cfg.impWinMs;
    if (lag <= maxWin) {
      out.push(t);
    }
  }

  out.sort((a, b) => a.tsMs - b.tsMs);

  if (cfg.preferClkOverImp) {
    const clks = out.filter((x) => x.kind === 'CLK');
    if (clks.length > 0) return clks;
  }

  return out;
}

export function calcRawWeights(
  pts: TouchPt[],
  convTsMs: number,
  model: AttrModel,
  cfg: AttrWinCfg = DEF_ATTR_CFG
): number[] {
  const n = pts.length;
  if (n === 0) return [];
  if (n === 1) return [1.0];

  if (model === 'LAST_TOUCH') {
    return pts.map((_, i) => (i === n - 1 ? 1.0 : 0));
  }

  if (model === 'FIRST_TOUCH') {
    return pts.map((_, i) => (i === 0 ? 1.0 : 0));
  }

  if (model === 'LINEAR') {
    const w = 1 / n;
    return pts.map(() => w);
  }

  if (model === 'U_SHAPED') {
    if (n === 2) return [0.5, 0.5];
    const midCount = n - 2;
    const midW = 0.2 / midCount;
    return pts.map((_, i) => {
      if (i === 0 || i === n - 1) return 0.4;
      return midW;
    });
  }

  const hl = Math.max(1, cfg.halfLifeMs);
  const raw = pts.map((p) => {
    const age = Math.max(0, convTsMs - p.tsMs);
    const val = Math.pow(2, -(age / hl));
    return Math.max(cfg.minWeight, val);
  });

  const sum = raw.reduce((a, b) => a + b, 0);
  if (sum <= 0) return pts.map(() => 1 / n);
  return raw.map((x) => x / sum);
}

export function allocateConvMicros(
  revMicros: number,
  weights: number[]
): number[] {
  if (weights.length === 0) return [];
  const alloc = weights.map((w) => Math.floor(revMicros * w));
  const used = alloc.reduce((a, b) => a + b, 0);
  let rem = revMicros - used;

  if (rem > 0) {
    let idx = weights.length - 1;
    while (rem > 0 && idx >= 0) {
      if (weights[idx] > 0) {
        alloc[idx] += 1;
        rem -= 1;
      }
      idx -= 1;
      if (idx < 0 && rem > 0) idx = weights.length - 1;
    }
  }

  return alloc;
}

export function runConvAttr(
  conv: ConvEvt,
  allTouches: TouchPt[],
  model: AttrModel,
  cfg: AttrWinCfg = DEF_ATTR_CFG
): AttrSplit[] {
  const elig = filterEligibleTouches(allTouches, conv, cfg);
  if (elig.length === 0) return [];

  const weights = calcRawWeights(elig, conv.tsMs, model, cfg);
  const micros = allocateConvMicros(conv.revMicros, weights);

  const splits: AttrSplit[] = [];
  for (let i = 0; i < elig.length; i++) {
    const pt = elig[i];
    const w = weights[i];
    if (w <= 0 && micros[i] <= 0) continue;

    splits.push({
      convId: conv.convId,
      touchId: pt.touchId,
      campaignId: pt.campaignId,
      kind: pt.kind,
      weight: Number(w.toFixed(6)),
      creditMicros: micros[i],
      lagMs: conv.tsMs - pt.tsMs,
    });
  }

  return splits;
}

export function buildCmpAttrRollup(
  convs: ConvEvt[],
  touches: TouchPt[],
  model: AttrModel,
  cfg: AttrWinCfg = DEF_ATTR_CFG
): CmpAttrRollup[] {
  const costMap = new Map<string, number>();
  for (const t of touches) {
    costMap.set(t.campaignId, (costMap.get(t.campaignId) ?? 0) + t.costMicros);
  }

  const acc = new Map<
    string,
    {
      convIds: Set<string>;
      frac: number;
      rev: number;
      clkW: number;
      totW: number;
    }
  >();

  for (const c of convs) {
    const splits = runConvAttr(c, touches, model, cfg);
    for (const s of splits) {
      let row = acc.get(s.campaignId);
      if (!row) {
        row = { convIds: new Set(), frac: 0, rev: 0, clkW: 0, totW: 0 };
        acc.set(s.campaignId, row);
      }
      row.convIds.add(s.convId);
      row.frac += s.weight;
      row.rev += s.creditMicros;
      row.totW += s.weight;
      if (s.kind === 'CLK') row.clkW += s.weight;
    }
  }

  const allCids = new Set<string>([...costMap.keys(), ...acc.keys()]);
  const out: CmpAttrRollup[] = [];

  for (const cid of allCids) {
    const cost = costMap.get(cid) ?? 0;
    const st = acc.get(cid);
    const rev = st?.rev ?? 0;
    const frac = st?.frac ?? 0;
    const convCount = st?.convIds.size ?? 0;
    const roas = cost > 0 ? Number((rev / cost).toFixed(4)) : 0;
    const cpaMicros = frac > 0 ? Math.round(cost / frac) : 0;
    const clkSharePct =
      st && st.totW > 0 ? Number(((st.clkW / st.totW) * 100).toFixed(2)) : 0;

    out.push({
      campaignId: cid,
      convCount,
      fracConv: Number(frac.toFixed(4)),
      attrRevMicros: rev,
      totalCostMicros: cost,
      roas,
      cpaMicros,
      clkSharePct,
    });
  }

  return out.sort((a, b) => b.attrRevMicros - a.attrRevMicros);
}