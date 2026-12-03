import { getDb, makeId } from '../db/db.js';
import { Rng } from './rng.js';
import { addPriceCard } from './pricing.js';
import { createWeighSlip } from './weighing.js';
import { createPayment } from './payment.js';
import { NIGHT_DATE } from '../config.js';
import type { FishClass, WeighLineInput } from './types.js';

/** 演练品种与等级（价格单位：分/kg） */
const SPECIES = [
  { species: '大黄鱼', grades: ['A', 'B'], basePrice: 8800 },
  { species: '带鱼', grades: ['A', 'B'], basePrice: 4200 },
  { species: '鲳鱼', grades: ['A', 'B'], basePrice: 6600 },
  { species: '墨鱼', grades: ['A', 'B'], basePrice: 3800 },
  { species: '鱿鱼', grades: ['A', 'B'], basePrice: 3200 },
  { species: '梭子蟹', grades: ['A', 'B'], basePrice: 7600 },
] as const;

const BOAT_PREFIX = ['浙奉渔', '浙象渔', '浙普渔'];
const SURNAMES = ['陈', '林', '王', '张', '李', '黄', '周', '吴', '徐', '孙'];
const CREW_NAMES = ['阿强', '阿海', '阿杰', '阿明', '阿龙', '阿峰', '阿勇', '阿军', '阿涛', '阿斌'];

/**
 * 一次性灌入一整套演练数据。
 * @returns 生成的支付流水号列表（供 mock 支付做回调演练）
 */
export function seedAll(seed = 20261203): {
  paymentNos: string[];
  boatCount: number;
  slipCount: number;
  txnCount: number;
  returnedSlipCount: number;
} {
  const rng = new Rng(seed);
  const db = getDb();
  const now = new Date().toISOString();

  // ---------- 1. 扣水率：活鱼/冰鲜默认 + 梭子蟹(活)专属 ----------
  const waterRates: { fishClass: FishClass; species: string | null; bp: number }[] = [
    { fishClass: 'live', species: null, bp: 500 }, // 活鱼默认扣水 5%
    { fishClass: 'chilled', species: null, bp: 800 }, // 冰鲜默认扣水 8%
    { fishClass: 'live', species: '梭子蟹', bp: 300 }, // 活蟹皮筋/水少，扣 3%
  ];
  waterRates.forEach((w, i) => {
    db.prepare(
      `INSERT INTO water_rate(id, fish_class, species, water_bp) VALUES (?, ?, ?, ?)`
    ).run(makeId('WR', i + 1), w.fishClass, w.species, w.bp);
  });

  // ---------- 2. 挂牌价：开秤 00:00 首发，之后只在整点调 ----------
  const baseHour = new Date(`${NIGHT_DATE}T00:00:00`);
  SPECIES.forEach((sp, si) => {
    sp.grades.forEach((grade, gi) => {
      const gradeFactor = grade === 'A' ? 1 : 0.72;
      for (let h = 0; h <= 4; h++) {
        const eff = new Date(baseHour.getTime() + h * 3600 * 1000);
        // 整点之间小幅波动（±6%），保证"整点才可调"
        const drift = h === 0 ? 1 : 1 + (rng.int(-6, 6) / 100);
        const price = Math.round(sp.basePrice * gradeFactor * drift);
        addPriceCard(
          makeId('PC', `${si + 1}${gi + 1}${h}`),
          sp.species,
          grade,
          eff.toISOString(),
          price
        );
      }
    });
  });

  // ---------- 3. 整晚冰价/油价 ----------
  db.prepare(
    `INSERT INTO night_input(id, night_date, ice_cents_per_kg, oil_cents_per_l)
     VALUES (?, ?, ?, ?)`
  ).run(makeId('NI', 1), NIGHT_DATE, 120, 780); // 冰 1.20元/kg，油 7.80元/L

  // ---------- 4. 18 条船 + 合伙协议 + 协议方 ----------
  const boatCount = 18;
  const boats: { id: string; name: string }[] = [];
  for (let b = 1; b <= boatCount; b++) {
    const boatId = makeId('BOAT', b);
    const name = `${rng.pick(BOAT_PREFIX)}${(1000 + b).toString()}`;
    const ownerName = `${rng.pick(SURNAMES)}老板`;
    db.prepare('INSERT INTO boat(id, name, owner_name, created_at) VALUES (?, ?, ?, ?)').run(
      boatId,
      name,
      ownerName,
      now
    );
    boats.push({ id: boatId, name });

    const partnershipId = makeId('PS', b);
    db.prepare(
      `INSERT INTO partnership(id, boat_id, effective_date, note) VALUES (?, ?, ?, ?)`
    ).run(partnershipId, boatId, NIGHT_DATE, '演练合伙协议');

    // 船员人数 2~3，分成合计 10000bp，船主兜底零头（这里直接凑整）
    const crewN = rng.int(2, 3);
    const crewBpEach = rng.pick([1800, 2000, 2200]);
    const crewTotal = crewBpEach * crewN;
    const ownerBp = 10000 - crewTotal;

    db.prepare(
      `INSERT INTO partner(id, partnership_id, name, role, share_bp) VALUES (?, ?, ?, 'owner', ?)`
    ).run(makeId('PTR', `${b}-O`), partnershipId, ownerName, ownerBp);
    for (let c = 1; c <= crewN; c++) {
      db.prepare(
        `INSERT INTO partner(id, partnership_id, name, role, share_bp) VALUES (?, ?, ?, 'crew', ?)`
      ).run(
        makeId('PTR', `${b}-C${c}`),
        partnershipId,
        `${rng.pick(SURNAMES)}${rng.pick(CREW_NAMES)}`,
        crewBpEach
      );
    }
  }

  // ---------- 5. 每船 1~3 次卸鱼的过磅单 + 整晚用冰用油 + 支付单 ----------
  const paymentNos: string[] = [];
  let slipCount = 0;
  let txnCount = 0;
  let returnedSlipCount = 0;

  for (const boat of boats) {
    const unloads = rng.int(1, 3);
    // 整晚用冰 800~3000kg、用油 120~400L（按船大小）
    const iceGrams = rng.int(800, 3000) * 1000;
    const oilMl = rng.int(120, 400) * 1000;
    db.prepare(
      `INSERT INTO boat_night_usage(id, boat_id, night_date, ice_grams, oil_ml)
       VALUES (?, ?, ?, ?, ?)`
    ).run(makeId('USE', boat.id), boat.id, NIGHT_DATE, iceGrams, oilMl);

    for (let u = 1; u <= unloads; u++) {
      // 卸鱼时刻落在 00:30 ~ 04:30
      const minute = rng.int(0, 59);
      const hour = rng.int(0, 4);
      const weighedAt = new Date(
        baseHour.getTime() + hour * 3600 * 1000 + minute * 60 * 1000
      ).toISOString();

      const lineN = rng.int(1, 3);
      const chosen = rng.sample([...SPECIES], lineN);
      // 约 8% 的过磅单整单筐当场退回（演示"退回筐不计货款、不生成交易"）
      const wholeSlipReturned = rng.next() < 0.08;
      const lines: WeighLineInput[] = chosen.map((sp) => {
        const grade = rng.pick(sp.grades as unknown as string[]);
        const fishClass: FishClass = rng.next() < 0.55 ? 'live' : 'chilled';
        const grossKg = rng.int(120, 900);
        const grossGrams = grossKg * 1000;
        // 整单退回：全部筐退回；否则约 18% 的行有部分退回（10~40%）
        let returnGrams = 0;
        if (wholeSlipReturned) {
          returnGrams = grossGrams;
        } else if (rng.next() < 0.18) {
          returnGrams = Math.round((grossGrams * rng.int(10, 40)) / 100);
        }
        return {
          species: sp.species,
          grade,
          fishClass,
          grossGrams,
          returnGrams,
        };
      });

      const created = createWeighSlip(boat.id, NIGHT_DATE, weighedAt, lines);
      slipCount += 1;
      if (created.allReturned) returnedSlipCount += 1;

      if (!created.allReturned && created.txnId) {
        txnCount += 1;
        const paymentNo = `PAY${NIGHT_DATE.replace(/-/g, '')}${String(txnCount).padStart(5, '0')}`;
        createPayment(makeId('PAY', txnCount), created.txnId, paymentNo, created.grossAmountCents);
        paymentNos.push(paymentNo);
      }
    }
  }

  return { paymentNos, boatCount, slipCount, txnCount, returnedSlipCount };
}
