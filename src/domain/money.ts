/**
 * 全局约定（消灭浮点误差，保证账平）：
 * - 所有金额一律用整数「分」(minor unit) 存储与计算
 * - 所有重量一律用整数「克」存储与计算
 * - 比例一律用整数「万分比」(basis point, 1 = 0.01%) 存储，满额 = 10000
 */

export type Cents = number;
export type Grams = number;
/** 万分比，10000 表示 100% */
export type BasisPoint = number;

export const RATIO_FULL: BasisPoint = 10000;

/** 四舍五入（仅用于把除法结果收束成整数的场景，金额源头都已结构化） */
export function roundHalfUp(n: number): number {
  return Math.sign(n) * Math.round(Math.abs(n));
}

/** a * bp / 10000，结果四舍五入到整数分 */
export function pctOf(amount: Cents, bp: BasisPoint): Cents {
  return roundHalfUp((amount * bp) / RATIO_FULL);
}

/** 克 -> 千克（仅用于展示） */
export function gramsToKg(g: Grams): number {
  return g / 1000;
}

/** 分 -> 元（仅用于展示，保留 2 位） */
export function centsToYuan(c: Cents): string {
  const neg = c < 0;
  const abs = Math.abs(c);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  return `${neg ? '-' : ''}${whole}.${frac.toString().padStart(2, '0')}`;
}

/** 克 -> "x.xxx kg" 展示 */
export function formatKg(g: Grams): string {
  return `${gramsToKg(g).toFixed(3)} kg`;
}

export interface SharePart {
  /** 分配键，调用方语义化传入 */
  key: string;
  /** 万分比 */
  bp: BasisPoint;
}

export interface AllocatedShare extends SharePart {
  amount: Cents;
}

/**
 * 把 total 按比例分给各方，保证各方金额之和严格等于 total。
 *
 * @param remainderKey 除不尽的零头归属键（本系统按协议归船主）。
 *   该键拿到的金额 = total - 其它各方按比例取整后的金额之和，
 *   因而恒等式 sum(amount) === total 永远成立。
 */
export function distributeByRatio(
  total: Cents,
  parts: SharePart[],
  remainderKey: string
): AllocatedShare[] {
  const bpSum = parts.reduce((s, p) => s + p.bp, 0);
  if (bpSum !== RATIO_FULL) {
    throw new Error(`比例之和必须等于 ${RATIO_FULL}，实际为 ${bpSum}`);
  }
  const hasRemainderOwner = parts.some((p) => p.key === remainderKey);
  if (!hasRemainderOwner) {
    throw new Error(`零头归属方 ${remainderKey} 不在分配名单中`);
  }

  const result: AllocatedShare[] = [];
  let allocated = 0;
  for (const p of parts) {
    if (p.key === remainderKey) continue; // 船主最后兜底
    const amount = pctOf(total, p.bp);
    result.push({ ...p, amount });
    allocated += amount;
  }
  const owner = parts.find((p) => p.key === remainderKey)!;
  result.push({ ...owner, amount: total - allocated });
  // 还原成输入顺序，便于阅读
  return parts.map((p) => result.find((r) => r.key === p.key)!);
}

/**
 * 按权重把 total 分摊到若干对象（用于把整晚的冰钱/油钱摊到各笔过磅交易）。
 * 用「大余数法」：先按权重取整，再把零头按最大小数余量依次补给前几名，
 * 保证 sum === total。weights 全 0 时平均兜底（零头给第一项）。
 */
export function apportionByWeight(total: Cents, weights: Cents[]): Cents[] {
  const n = weights.length;
  if (n === 0) return [];
  const weightSum = weights.reduce((s, w) => s + w, 0);

  if (weightSum <= 0) {
    // 无可用权重：平均分配，零头给第一项
    const base = Math.floor(total / n);
    const out = new Array<Cents>(n).fill(base);
    out[0] = total - base * (n - 1);
    return out;
  }

  const quotients: number[] = [];
  const floors: Cents[] = [];
  for (const w of weights) {
    const exact = (total * w) / weightSum;
    quotients.push(exact);
    floors.push(Math.floor(exact));
  }
  let remainder = total - floors.reduce((s, f) => s + f, 0);
  // 按小数余量从大到小补
  const order = quotients
    .map((q, i) => ({ i, frac: q - Math.floor(q) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i)
    .map((x) => x.i);
  let k = 0;
  while (remainder > 0) {
    const idx = order[k % n];
    if (idx === undefined || floors[idx] === undefined) break;
    floors[idx] += 1;
    remainder -= 1;
    k += 1;
  }
  return floors;
}
