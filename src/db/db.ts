import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA = `
PRAGMA foreign_keys = ON;

-- 船
CREATE TABLE IF NOT EXISTS boat (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  owner_name    TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

-- 合伙协议（一条船一份，按船覆盖；本演练每船一份）
CREATE TABLE IF NOT EXISTS partnership (
  id                TEXT PRIMARY KEY,
  boat_id           TEXT NOT NULL UNIQUE REFERENCES boat(id),
  -- 万分比；协议各方(含船主)的分成比例之和必须 = 10000
  effective_date    TEXT NOT NULL,
  note              TEXT
);

-- 协议方（船主 + 船员合伙人）
CREATE TABLE IF NOT EXISTS partner (
  id              TEXT PRIMARY KEY,
  partnership_id  TEXT NOT NULL REFERENCES partnership(id),
  name            TEXT NOT NULL,
  role            TEXT NOT NULL,            -- owner | crew
  share_bp        INTEGER NOT NULL          -- 万分比分成
);

-- 扣水比例（去皮）：活鱼 / 冰鲜 两套，可按品种覆盖
CREATE TABLE IF NOT EXISTS water_rate (
  id              TEXT PRIMARY KEY,
  fish_class      TEXT NOT NULL,            -- live | chilled
  species         TEXT,                     -- NULL 表示该大类的默认值
  water_bp        INTEGER NOT NULL,         -- 扣水万分比
  UNIQUE(fish_class, species)
);

-- 挂牌价（同一品种同一等级，开秤后只允许在整点调整）
CREATE TABLE IF NOT EXISTS price_card (
  id              TEXT PRIMARY KEY,
  species         TEXT NOT NULL,
  grade           TEXT NOT NULL,
  effective_at    TEXT NOT NULL,            -- 必须落在整点
  price_cents_per_kg INTEGER NOT NULL,
  UNIQUE(species, grade, effective_at)
);

-- 整晚投入价格（当天冰价、油价）
CREATE TABLE IF NOT EXISTS night_input (
  id               TEXT PRIMARY KEY,
  night_date       TEXT NOT NULL UNIQUE,    -- 该晚归属日期 YYYY-MM-DD
  ice_cents_per_kg INTEGER NOT NULL,
  oil_cents_per_l  INTEGER NOT NULL
);

-- 每条船整晚实际用冰/用油（一晚上只记一次）
CREATE TABLE IF NOT EXISTS boat_night_usage (
  id              TEXT PRIMARY KEY,
  boat_id         TEXT NOT NULL REFERENCES boat(id),
  night_date      TEXT NOT NULL,
  ice_grams       INTEGER NOT NULL,
  oil_ml          INTEGER NOT NULL,
  UNIQUE(boat_id, night_date)
);

-- 过磅单（同船一晚可有多张，每张单独定价）
CREATE TABLE IF NOT EXISTS weigh_slip (
  id              TEXT PRIMARY KEY,
  boat_id         TEXT NOT NULL REFERENCES boat(id),
  night_date      TEXT NOT NULL,
  seq_in_night    INTEGER NOT NULL,         -- 该船当晚第几卸
  weighed_at      TEXT NOT NULL,
  status          TEXT NOT NULL,            -- active | returned
  return_reason   TEXT,
  created_at      TEXT NOT NULL,
  UNIQUE(boat_id, night_date, seq_in_night)
);

-- 过磅明细行
CREATE TABLE IF NOT EXISTS weigh_slip_line (
  id              TEXT PRIMARY KEY,
  slip_id         TEXT NOT NULL REFERENCES weigh_slip(id),
  species         TEXT NOT NULL,
  grade           TEXT NOT NULL,
  fish_class      TEXT NOT NULL,            -- live | chilled
  gross_grams     INTEGER NOT NULL,         -- 过磅毛重
  water_bp        INTEGER NOT NULL,         -- 当时适用的扣水率（快照）
  net_grams       INTEGER NOT NULL,         -- 去皮后净重
  price_cents_per_kg INTEGER NOT NULL,      -- 该行适用挂牌价（快照）
  line_amount_cents INTEGER NOT NULL,       -- 该行货款 = 净重(kg)*单价
  returned        INTEGER NOT NULL DEFAULT 0, -- 鱼贩当场退回的筐
  return_grams    INTEGER NOT NULL DEFAULT 0,
  UNIQUE(slip_id, species, grade, fish_class)
);

-- 交易（一张有效过磅单生成一笔）
CREATE TABLE IF NOT EXISTS txn (
  id                  TEXT PRIMARY KEY,
  slip_id             TEXT NOT NULL UNIQUE,
  boat_id             TEXT NOT NULL,
  night_date          TEXT NOT NULL,
  gross_amount_cents  INTEGER NOT NULL,     -- 货款（退回筐已冲掉）
  status              TEXT NOT NULL,        -- pending_pay | paid | refunded | reversed
  created_at          TEXT NOT NULL
);

-- 分账计划（一笔交易可有多版本：冲正后重新分账 version 递增）
CREATE TABLE IF NOT EXISTS split_plan (
  id              TEXT PRIMARY KEY,
  txn_id          TEXT NOT NULL REFERENCES txn(id),
  version         INTEGER NOT NULL,
  is_current      INTEGER NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE(txn_id, version)
);

-- 分账计划行（船主/船员/码头费/冰钱/油款；固定费用与合伙分成同表）
CREATE TABLE IF NOT EXISTS split_plan_line (
  id              TEXT PRIMARY KEY,
  plan_id         TEXT NOT NULL REFERENCES split_plan(id),
  party_type      TEXT NOT NULL,            -- owner | crew | fee_management | fee_ice | fee_oil
  party_id        TEXT,                     -- 协议方 id（费用类为空）
  party_name      TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL,
  seq             INTEGER NOT NULL
);

-- 支付单（对接第三方支付；一个支付流水号唯一）
CREATE TABLE IF NOT EXISTS payment (
  id                  TEXT PRIMARY KEY,
  txn_id              TEXT NOT NULL REFERENCES txn(id),
  payment_no          TEXT NOT NULL UNIQUE, -- 第三方支付流水号（回调去重键）
  amount_cents        INTEGER NOT NULL,
  state               TEXT NOT NULL,        -- pending | succeeded | refunded | failed
  requested_at        TEXT NOT NULL,
  succeeded_at        TEXT,
  refunded_at         TEXT
);

-- 回调事件（只追加；按 支付流水号+事件号 去重，乱序到达也能重放推导）
CREATE TABLE IF NOT EXISTS payment_event (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_no      TEXT NOT NULL,
  event_no        TEXT NOT NULL,            -- 支付方事件序号（支付侧单调）
  event_type      TEXT NOT NULL,            -- payment.succeeded | payment.refunded | payment.failed
  amount_cents    INTEGER NOT NULL,
  occurred_at     TEXT NOT NULL,            -- 支付侧事件发生时间
  received_at     TEXT NOT NULL,            -- 我方实际收到时间（乱序体现在这）
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE(payment_no, event_no)
);

-- 账本分录（借贷统一用带符号金额；成功为正，退款/冲正为负）
CREATE TABLE IF NOT EXISTS ledger_entry (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  txn_id          TEXT NOT NULL,
  payment_no      TEXT,
  party_type      TEXT NOT NULL,
  party_id        TEXT,
  party_name      TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL,         -- 带符号
  entry_kind      TEXT NOT NULL,            -- split | refund | reversal
  plan_id         TEXT,
  created_at      TEXT NOT NULL
);

-- 冲正登记（有争议整笔冲正再重新分）
CREATE TABLE IF NOT EXISTS reversal (
  id              TEXT PRIMARY KEY,
  txn_id          TEXT NOT NULL,
  old_plan_id     TEXT NOT NULL,
  new_plan_id     TEXT,
  reason          TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

-- 对账结果
CREATE TABLE IF NOT EXISTS reconciliation (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  night_date      TEXT NOT NULL,
  run_at          TEXT NOT NULL,
  txn_total_cents       INTEGER NOT NULL,
  ledger_total_cents    INTEGER NOT NULL,
  paid_count            INTEGER NOT NULL,
  refunded_count        INTEGER NOT NULL,
  pending_count         INTEGER NOT NULL,
  reversed_count        INTEGER NOT NULL,
  balanced              INTEGER NOT NULL,    -- 1 平 / 0 不平
  detail_json           TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_txn_night ON txn(night_date);
CREATE INDEX IF NOT EXISTS idx_slip_night ON weigh_slip(night_date);
CREATE INDEX IF NOT EXISTS idx_ledger_txn ON ledger_entry(txn_id);
CREATE INDEX IF NOT EXISTS idx_event_payment ON payment_event(payment_no);
`;

let dbInstance: DatabaseSync | null = null;

export function openDb(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

export function setDefaultDb(db: DatabaseSync): void {
  dbInstance = db;
}

export function getDb(): DatabaseSync {
  if (!dbInstance) throw new Error('数据库尚未初始化，请先 openDb/setDefaultDb');
  return dbInstance;
}

/** 在一个事务里执行；node:sqlite 无内置 transaction helper，手动 BEGIN/COMMIT。 */
export function withTx<T>(fn: () => T): T {
  const db = getDb();
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** 业务实体 id 生成（无前导时间依赖，可读即可） */
export function makeId(prefix: string, n: number | string): string {
  return `${prefix}_${String(n).padStart(4, '0')}`;
}
