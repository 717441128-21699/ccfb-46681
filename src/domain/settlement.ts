import { getDb, makeId, withTx } from '../db/db.js';
import {
  apportionByWeight,
  distributeByRatio,
  type Cents,
} from './money.js';
import { MANAGEMENT_FEE_BP, type PartyType } from './types.js';

interface TxnRow {
  id: string;
  boat_id: string;
  night_date: string;
  gross_amount_cents: number;
  status: string;
}

interface PartnerRow {
  id: string;
  partnership_id: string;
  name: string;
  role: string;
  share_bp: number;
}

interface UsageRow {
  ice_grams: number;
  oil_ml: number;
}

interface InputRow {
  ice_cents_per_kg: number;
  oil_cents_per_l: number;
}

export interface SplitLineView {
  partyType: PartyType;
  partyId: string | null;
  partyName: string;
  amountCents: Cents;
}

export interface BoatNightSettlement {
  boatId: string;
  nightDate: string;
  txnCount: number;
  grossTotalCents: Cents;
  managementTotalCents: Cents;
  iceTotalCents: Cents;
  oilTotalCents: Cents;
  partnerPayout: Record<string, Cents>; // 协议方 id -> 整晚到手
  ownerNetCents: Cents; // 船主整晚净收入
  plans: { txnId: string; planId: string; lines: SplitLineView[]; gross: Cents }[];
}

function getNightInput(nightDate: string): InputRow {
  const row = getDb()
    .prepare('SELECT ice_cents_per_kg, oil_cents_per_l FROM night_input WHERE night_date = ?')
    .get(nightDate) as InputRow | undefined;
  if (!row) throw new Error(`缺少当晚投入价格: ${nightDate}`);
  return row;
}

function getPartners(boatId: string): PartnerRow[] {
  const rows = getDb()
    .prepare(
      `SELECT p.* FROM partner p
       JOIN partnership ps ON ps.id = p.partnership_id
       WHERE ps.boat_id = ? ORDER BY p.role DESC, p.id`
    )
    .all(boatId) as unknown as PartnerRow[];
  if (rows.length === 0) throw new Error(`船 ${boatId} 没有合伙协议方`);
  return rows;
}

/** 整晚冰钱（分）= 用冰克数/1000 * 冰价(分/kg)，四舍五入 */
function iceCost(iceGrams: number, iceCentsPerKg: number): Cents {
  return Math.round((iceGrams * iceCentsPerKg) / 1000);
}

/** 整晚油款（分）= 用油毫升/1000 * 油价(分/L)，四舍五入 */
function oilCost(oilMl: number, oilCentsPerL: number): Cents {
  return Math.round((oilMl * oilCentsPerL) / 1000);
}

/** 为单笔交易生成一版分账计划（is_current 由调用方在事务内处理） */
function buildPlanForTxn(
  txn: TxnRow,
  partners: PartnerRow[],
  managementFee: Cents,
  iceFee: Cents,
  oilFee: Cents,
  planId: string,
  version: number
): SplitLineView[] {
  const db = getDb();
  const gross = txn.gross_amount_cents;

  // 先扣三项固定费用，剩余按合伙协议分
  const distributable = gross - managementFee - iceFee - oilFee;
  const owner = partners.find((p) => p.role === 'owner')!;
  if (!owner) throw new Error(`船 ${txn.boat_id} 的协议缺少船主`);
  const crew = partners.filter((p) => p.role !== 'owner');

  // 非船主船员先按比例取整，零头全部归船主（协议约定）
  const partnerParts = partners.map((p) => ({ key: p.id, bp: p.share_bp }));
  const allocated = distributeByRatio(distributable, partnerParts, owner.id);

  db.prepare(
    `INSERT INTO split_plan(id, txn_id, version, is_current, created_at)
     VALUES (?, ?, ?, 1, ?)`
  ).run(planId, txn.id, version, new Date().toISOString());

  const lines: SplitLineView[] = [];
  const push = (
    partyType: PartyType,
    partyId: string | null,
    partyName: string,
    amount: Cents
  ) => {
    lines.push({ partyType, partyId, partyName, amountCents: amount });
  };

  push('fee_management', null, '码头管理费', managementFee);
  push('fee_ice', null, '冰厂冰钱', iceFee);
  push('fee_oil', null, '代收油款', oilFee);
  for (const a of allocated) {
    const p = partners.find((x) => x.id === a.key)!;
    push(p.role === 'owner' ? 'owner' : 'crew', p.id, p.name, a.amount);
  }

  // 恒等式断言：分录之和必须正好等于货款
  const sum = lines.reduce((s, l) => s + l.amountCents, 0);
  if (sum !== gross) {
    throw new Error(`分账不平: txn=${txn.id} sum=${sum} gross=${gross}`);
  }

  lines.forEach((l, i) => {
    db.prepare(
      `INSERT INTO split_plan_line(id, plan_id, party_type, party_id, party_name, amount_cents, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(makeId('SPL', `${planId}-${i + 1}`), planId, l.partyType, l.partyId, l.partyName, l.amountCents, i);
  });

  // 防止未使用变量告警（crew 已通过 allocated 覆盖）
  void crew;
  return lines;
}

/**
 * 结算一条船整晚的全部交易：
 * 1. 整晚冰/油实际成本各算一次；
 * 2. 按各笔货值用大余数法把冰钱、油钱摊到每笔（保证各笔分摊之和 == 整晚成本）；
 * 3. 每笔内部再分管理费/冰/油/合伙分成，零头归船主。
 */
export function settleBoatNight(boatId: string, nightDate: string): BoatNightSettlement {
  return withTx(() => {
    const db = getDb();
    const input = getNightInput(nightDate);
    const partners = getPartners(boatId);
    const usage = db
      .prepare(
        `SELECT ice_grams, oil_ml FROM boat_night_usage
         WHERE boat_id = ? AND night_date = ?`
      )
      .get(boatId, nightDate) as UsageRow | undefined;
    if (!usage) throw new Error(`船 ${boatId} 当晚缺少用冰/用油记录`);

    const txns = db
      .prepare(
        `SELECT * FROM txn WHERE boat_id = ? AND night_date = ?
         ORDER BY id`
      )
      .all(boatId, nightDate) as unknown as TxnRow[];
    if (txns.length === 0) throw new Error(`船 ${boatId} 当晚没有可结算交易`);

    const totalIce = iceCost(usage.ice_grams, input.ice_cents_per_kg);
    const totalOil = oilCost(usage.oil_ml, input.oil_cents_per_l);
    const weights = txns.map((t) => t.gross_amount_cents);
    const icePerTxn = apportionByWeight(totalIce, weights);
    const oilPerTxn = apportionByWeight(totalOil, weights);

    const partnerPayout: Record<string, Cents> = {};
    for (const p of partners) partnerPayout[p.id] = 0;
    let grossTotal = 0;
    let mgmtTotal = 0;
    let iceTotal = 0;
    let oilTotal = 0;

    const plans: BoatNightSettlement['plans'] = [];

    txns.forEach((txn, idx) => {
      const gross = txn.gross_amount_cents;
      const managementFee = Math.round((gross * MANAGEMENT_FEE_BP) / 10000);
      const iceFee = icePerTxn[idx]!;
      const oilFee = oilPerTxn[idx]!;

      const version = 1;
      const planId = makeId('PLAN', `${txn.id}-v${version}`);
      const lines = buildPlanForTxn(txn, partners, managementFee, iceFee, oilFee, planId, version);

      grossTotal += gross;
      mgmtTotal += managementFee;
      iceTotal += iceFee;
      oilTotal += oilFee;
      for (const l of lines) {
        if (l.partyType === 'owner' || l.partyType === 'crew') {
          const pid = l.partyId;
          if (pid) partnerPayout[pid] = (partnerPayout[pid] ?? 0) + l.amountCents;
        }
      }
      plans.push({ txnId: txn.id, planId, lines, gross });
    });

    // 整晚分摊守恒
    if (iceTotal !== totalIce) throw new Error('冰钱分摊不守恒');
    if (oilTotal !== totalOil) throw new Error('油款分摊不守恒');

    const owner = partners.find((p) => p.role === 'owner')!;
    const ownerNet = partnerPayout[owner.id]!;

    return {
      boatId,
      nightDate,
      txnCount: txns.length,
      grossTotalCents: grossTotal,
      managementTotalCents: mgmtTotal,
      iceTotalCents: iceTotal,
      oilTotalCents: oilTotal,
      partnerPayout,
      ownerNetCents: ownerNet,
      plans,
    };
  });
}

/** 读取某笔交易当前分账计划行 */
export function getCurrentPlanLines(txnId: string): { planId: string; lines: SplitLineView[] } {
  const db = getDb();
  const plan = db
    .prepare('SELECT id FROM split_plan WHERE txn_id = ? AND is_current = 1')
    .get(txnId) as { id: string } | undefined;
  if (!plan) throw new Error(`交易 ${txnId} 还没有分账计划`);
  const rows = db
    .prepare('SELECT party_type, party_id, party_name, amount_cents FROM split_plan_line WHERE plan_id = ? ORDER BY seq')
    .all(plan.id) as unknown as {
    party_type: PartyType;
    party_id: string | null;
    party_name: string;
    amount_cents: number;
  }[];
  return {
    planId: plan.id,
    lines: rows.map((r) => ({
      partyType: r.party_type,
      partyId: r.party_id,
      partyName: r.party_name,
      amountCents: r.amount_cents,
    })),
  };
}
