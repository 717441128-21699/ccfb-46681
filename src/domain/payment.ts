import { getDb, withTx } from '../db/db.js';
import type { CallbackPayload, CallbackEventType, PaymentState } from './types.js';
import { getCurrentPlanLines } from './settlement.js';

interface PaymentRow {
  id: string;
  txn_id: string;
  payment_no: string;
  amount_cents: number;
  state: PaymentState;
  requested_at: string;
  succeeded_at: string | null;
  refunded_at: string | null;
}

interface EventRow {
  id: number;
  payment_no: string;
  event_no: string;
  event_type: CallbackEventType;
  amount_cents: number;
  occurred_at: string;
  received_at: string;
  duplicate_count: number;
}

export interface IngestResult {
  paymentNo: string;
  duplicate: boolean;
  stateBefore: PaymentState;
  stateAfter: PaymentState;
  transitioned: boolean;
  ignoredReason?: string;
}

/** 为一笔交易生成支付单（一个支付流水号） */
export function createPayment(
  paymentId: string,
  txnId: string,
  paymentNo: string,
  amountCents: number
): PaymentRow {
  return withTx(() => {
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO payment(id, txn_id, payment_no, amount_cents, state, requested_at)
       VALUES (?, ?, ?, ?, 'pending', ?)`
    ).run(paymentId, txnId, paymentNo, amountCents, now);
    return db.prepare('SELECT * FROM payment WHERE id = ?').get(paymentId) as unknown as PaymentRow;
  });
}

export function getPaymentByNo(paymentNo: string): PaymentRow {
  const row = getDb().prepare('SELECT * FROM payment WHERE payment_no = ?').get(paymentNo);
  if (!row) throw new Error(`支付单不存在: ${paymentNo}`);
  return row as unknown as PaymentRow;
}

/**
 * 依据已落库的事件，按支付侧 event_no 顺序重放，推导支付最终状态。
 * 乱序到达（如先收到退款）也能得到确定结果：退款在支付成功之前到达时，
 * 重放顺序里 succeeded 先于 refunded，最终仍是 refunded。
 */
function deriveState(events: EventRow[]): PaymentState {
  const ordered = [...events].sort((a, b) => a.event_no.localeCompare(b.event_no));
  let state: PaymentState = 'pending';
  let succeededAt: string | null = null;
  for (const e of ordered) {
    if (e.event_type === 'payment.succeeded') {
      state = 'succeeded';
      succeededAt = e.occurred_at;
    } else if (e.event_type === 'payment.refunded') {
      // 只有在支付成功之后出现的退款才有效（重放顺序天然保证）
      if (state === 'succeeded') state = 'refunded';
    } else if (e.event_type === 'payment.failed') {
      if (state === 'pending') state = 'failed';
    }
  }
  void succeededAt;
  return state;
}

/** 成功支付：把当前分账计划的每一行作为正分录入账 */
function postSplitEntries(txnId: string, paymentNo: string, planId: string): void {
  const db = getDb();
  const { lines } = getCurrentPlanLines(txnId);
  const now = new Date().toISOString();
  for (const l of lines) {
    db.prepare(
      `INSERT INTO ledger_entry(txn_id, payment_no, party_type, party_id, party_name,
         amount_cents, entry_kind, plan_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'split', ?, ?)`
    ).run(txnId, paymentNo, l.partyType, l.partyId, l.partyName, l.amountCents, planId, now);
  }
}

/** 退款：把成功分录整笔红字冲回（负号），entry_kind=refund */
function postRefundReversals(txnId: string, paymentNo: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  const originals = db
    .prepare(
      `SELECT * FROM ledger_entry WHERE txn_id = ? AND entry_kind = 'split'
       AND NOT EXISTS (
         SELECT 1 FROM ledger_entry r
         WHERE r.txn_id = ledger_entry.txn_id
           AND r.payment_no = ledger_entry.payment_no
           AND r.entry_kind = 'refund'
       )`
    )
    .all(txnId) as {
    payment_no: string;
    party_type: string;
    party_id: string | null;
    party_name: string;
    amount_cents: number;
    plan_id: string | null;
  }[];
  for (const o of originals) {
    db.prepare(
      `INSERT INTO ledger_entry(txn_id, payment_no, party_type, party_id, party_name,
         amount_cents, entry_kind, plan_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'refund', ?, ?)`
    ).run(txnId, paymentNo, o.party_type, o.party_id, o.party_name, -o.amount_cents, o.plan_id, now);
  }
}

/**
 * 接收一条第三方回调。
 * - 按 (payment_no, event_no) 唯一约束去重；重复推送只累加 duplicate_count，不重复入账。
 * - 乱序到达：事件先落库，再按 event_no 重放推导最终态。
 * - 状态发生真实迁移时才写账本，保证 exactly-once。
 */
export function ingestCallback(payload: CallbackPayload): IngestResult {
  return withTx(() => {
    const db = getDb();
    const payment = getPaymentByNo(payload.paymentNo);
    const stateBefore = payment.state;
    const receivedAt = new Date().toISOString();

    if (payload.amountCents !== payment.amount_cents) {
      throw new Error(
        `回调金额 ${payload.amountCents} 与支付单 ${payment.amount_cents} 不符，拒绝入账`
      );
    }

    // 1) 去重落库
    const existing = db
      .prepare('SELECT id, duplicate_count FROM payment_event WHERE payment_no = ? AND event_no = ?')
      .get(payload.paymentNo, payload.eventNo) as
      | { id: number; duplicate_count: number }
      | undefined;

    let duplicate = false;
    if (existing) {
      duplicate = true;
      db.prepare('UPDATE payment_event SET duplicate_count = duplicate_count + 1 WHERE id = ?').run(
        existing.id
      );
    } else {
      db.prepare(
        `INSERT INTO payment_event(payment_no, event_no, event_type, amount_cents, occurred_at, received_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        payload.paymentNo,
        payload.eventNo,
        payload.eventType,
        payload.amountCents,
        payload.occurredAt,
        receivedAt
      );
    }

    // 2) 重放推导最终态
    const events = db
      .prepare('SELECT * FROM payment_event WHERE payment_no = ?')
      .all(payload.paymentNo) as unknown as EventRow[];
    const stateAfter = deriveState(events);

    let transitioned = false;
    let ignoredReason: string | undefined;
    const now = new Date().toISOString();
    const hasSplitEntry = (): boolean =>
      !!db
        .prepare(`SELECT 1 FROM ledger_entry WHERE txn_id = ? AND entry_kind = 'split' LIMIT 1`)
        .get(payment.txn_id);

    if (stateAfter !== stateBefore) {
      if (stateAfter === 'succeeded') {
        db.prepare(
          `UPDATE payment SET state='succeeded', succeeded_at=? WHERE id=?`
        ).run(now, payment.id);
        db.prepare(`UPDATE txn SET status='paid' WHERE id=?`).run(payment.txn_id);
        // 幂等：只有尚无成功分录时才入账，重复/重放不会重复分账
        if (!hasSplitEntry()) {
          const { planId } = getCurrentPlanLines(payment.txn_id);
          postSplitEntries(payment.txn_id, payment.payment_no, planId);
        }
        transitioned = true;
      } else if (stateAfter === 'refunded') {
        // 乱序补偿：退款事件先到、成功事件后到时，重放会从 pending 直接收敛到 refunded，
        // 中间的 succeeded 从未落过库。这里先补出成功 split，再整笔红字冲回，
        // 既保证"成功过又退款"的留痕完整，又使账本净额为 0。
        if (!hasSplitEntry()) {
          const { planId } = getCurrentPlanLines(payment.txn_id);
          postSplitEntries(payment.txn_id, payment.payment_no, planId);
        }
        db.prepare(`UPDATE payment SET state='refunded', refunded_at=? WHERE id=?`).run(
          now,
          payment.id
        );
        db.prepare(`UPDATE txn SET status='refunded' WHERE id=?`).run(payment.txn_id);
        postRefundReversals(payment.txn_id, payment.payment_no);
        transitioned = true;
      } else if (stateAfter === 'failed') {
        db.prepare(`UPDATE payment SET state='failed' WHERE id=?`).run(payment.id);
        transitioned = true;
      } else {
        ignoredReason = `未处理的目标状态 ${stateAfter}，保持 ${stateBefore}`;
      }
    }

    return {
      paymentNo: payload.paymentNo,
      duplicate,
      stateBefore,
      stateAfter: transitioned ? stateAfter : stateBefore,
      transitioned,
      ignoredReason,
    };
  });
}

export function listEvents(paymentNo: string): EventRow[] {
  return getDb()
    .prepare('SELECT * FROM payment_event WHERE payment_no = ? ORDER BY id')
    .all(paymentNo) as unknown as EventRow[];
}
