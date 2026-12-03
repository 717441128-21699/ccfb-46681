import { getDb } from '../db/db.js';
import { roundHalfUp, type BasisPoint, type Cents, type Grams } from './money.js';
import type { FishClass } from './types.js';

/** 某大类默认扣水率（品种未单独配置时使用） */
export function getDefaultWaterRate(fishClass: FishClass): BasisPoint {
  const row = getDb()
    .prepare(
      `SELECT water_bp FROM water_rate
       WHERE fish_class = ? AND species IS NULL`
    )
    .get(fishClass) as { water_bp: number } | undefined;
  if (!row) throw new Error(`缺少 ${fishClass} 默认扣水率`);
  return row.water_bp;
}

/** 取某品种某大类适用扣水率：优先品种专属，缺省回落到大类默认 */
export function resolveWaterRate(species: string, fishClass: FishClass): BasisPoint {
  const row = getDb()
    .prepare(
      `SELECT water_bp FROM water_rate
       WHERE fish_class = ? AND species = ?`
    )
    .get(fishClass, species) as { water_bp: number } | undefined;
  return row ? row.water_bp : getDefaultWaterRate(fishClass);
}

/** 毛重 -> 净重（扣水去皮），整数克、四舍五入 */
export function applyWaterRate(grossGrams: Grams, waterBp: BasisPoint): Grams {
  if (grossGrams < 0) throw new Error('毛重不能为负');
  return roundHalfUp((grossGrams * (10000 - waterBp)) / 10000);
}

/** 校验挂牌价生效时间必须落在整点（开秤后只允许整点调价） */
export function assertOnHour(iso: string): void {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error(`非法时间: ${iso}`);
  if (d.getMinutes() !== 0 || d.getSeconds() !== 0 || d.getMilliseconds() !== 0) {
    throw new Error(`挂牌价只能在整点调整，收到的生效时间不是整点: ${iso}`);
  }
}

/**
 * 取某品种某等级在某时刻适用的挂牌价：
 * effective_at <= at 的最新一张。
 */
export function getPriceAt(
  species: string,
  grade: string,
  at: string
): { priceCentsPerKg: Cents; effectiveAt: string } {
  const row = getDb()
    .prepare(
      `SELECT price_cents_per_kg, effective_at FROM price_card
       WHERE species = ? AND grade = ? AND effective_at <= ?
       ORDER BY effective_at DESC LIMIT 1`
    )
    .get(species, grade, at) as
    | { price_cents_per_kg: number; effective_at: string }
    | undefined;
  if (!row) throw new Error(`品种 ${species}/${grade} 在 ${at} 没有可用挂牌价`);
  return { priceCentsPerKg: row.price_cents_per_kg, effectiveAt: row.effective_at };
}

/** 新增一张挂牌价（强制整点） */
export function addPriceCard(
  id: string,
  species: string,
  grade: string,
  effectiveAt: string,
  priceCentsPerKg: Cents
): void {
  assertOnHour(effectiveAt);
  if (priceCentsPerKg <= 0) throw new Error('挂牌价必须为正');
  getDb()
    .prepare(
      `INSERT INTO price_card(id, species, grade, effective_at, price_cents_per_kg)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(id, species, grade, effectiveAt, priceCentsPerKg);
}

/** 某行货款（分）= 净重(kg, 三位小数) * 单价(分/kg)，结果四舍五入到分 */
export function calcLineAmount(netGrams: Grams, priceCentsPerKg: Cents): Cents {
  return roundHalfUp((netGrams * priceCentsPerKg) / 1000);
}
