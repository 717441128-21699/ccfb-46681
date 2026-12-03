import { getDb } from '../db/db.js';
import { centsToYuan, type Cents } from './money.js';

export interface TxnRecon {
  txnId: string;
  boatId: string;
  status: string;
  grossCents: Cents;
  ledgerSumCents: Cents;
  expectedLedgerCents: Cents;
  paymentState: string | null;
  eventCount: number;
  duplicateEvents: number;
  balanced: boolean;
  problems: string[];
}

export interface ReconReport {
  nightDate: string;
  runAt: string;
  txnCount: number;
  paidCount: number;
  refundedCount: number;
  pendingCount: number;
  reversedCount: number;
  txnTotalCents: Cents; // 已支付且当前有效交易的货款合计
  ledgerTotalCents: Cents; // 这些交易的账本净额合计
  balanced: boolean;
  txns: TxnRecon[];
}

/**
 * 全晚对账。逐笔校验：
 * - paid：账本净额(含 split/refund/reversal)应正好等于货款；
 * - refunded：红冲后账本净额应为 0；
 * - pending_pay：还没入账，账本应为 0；
 * - 支付单状态与交易状态一致；
 * 再汇总核对总账。
 */
export function reconcile(nightDate: string): ReconReport {
  const db = getDb();
  const txns = db
    .prepare('SELECT * FROM txn WHERE night_date = ? ORDER BY id')
    .all(nightDate) as {
    id: string;
    boat_id: string;
    gross_amount_cents: number;
    status: string;
  }[];

  const txnRecons: TxnRecon[] = [];
  let txnTotal = 0;
  let ledgerTotal = 0;
  let paid = 0;
  let refunded = 0;
  let pending = 0;
  let reversed = 0;
  let allBalanced = true;

  for (const txn of txns) {
    const problems: string[] = [];
    const sumRow = db
      .prepare('SELECT COALESCE(SUM(amount_cents),0) s FROM ledger_entry WHERE txn_id = ?')
      .get(txn.id) as { s: number };
    const ledgerSum = sumRow.s;

    const payment = db
      .prepare('SELECT state FROM payment WHERE txn_id = ?')
      .get(txn.id) as { state: string } | undefined;
    const evRow = db
      .prepare(
        `SELECT COUNT(*) c, COALESCE(SUM(duplicate_count),0) d
         FROM payment_event WHERE payment_no = (SELECT payment_no FROM payment WHERE txn_id = ?)`
      )
      .get(txn.id) as { c: number; d: number };

    let expected: Cents;
    if (txn.status === 'paid') {
      expected = txn.gross_amount_cents;
      paid += 1;
      txnTotal += txn.gross_amount_cents;
      ledgerTotal += ledgerSum;
    } else if (txn.status === 'refunded') {
      expected = 0;
      refunded += 1;
    } else if (txn.status === 'reversed') {
      expected = 0;
      reversed += 1;
    } else {
      expected = 0;
      pending += 1;
    }

    const balanced = ledgerSum === expected;
    if (!balanced) {
      allBalanced = false;
      problems.push(`账本净额 ${centsToYuan(ledgerSum)} ≠ 应有 ${centsToYuan(expected)}`);
    }

    // 支付态与交易态一致性
    if (payment) {
      const map: Record<string, string[]> = {
        paid: ['succeeded'],
        refunded: ['refunded'],
        pending_pay: ['pending'],
        reversed: ['succeeded'],
      };
      const okStates = map[txn.status] ?? [];
      if (!okStates.includes(payment.state)) {
        allBalanced = false;
        problems.push(`交易状态 ${txn.status} 与支付态 ${payment.state} 不一致`);
      }
    } else if (txn.status !== 'pending_pay') {
      problems.push('缺少支付单');
    }

    txnRecons.push({
      txnId: txn.id,
      boatId: txn.boat_id,
      status: txn.status,
      grossCents: txn.gross_amount_cents,
      ledgerSumCents: ledgerSum,
      expectedLedgerCents: expected,
      paymentState: payment ? payment.state : null,
      eventCount: evRow.c,
      duplicateEvents: evRow.d,
      balanced,
      problems,
    });
  }

  if (txnTotal !== ledgerTotal) allBalanced = false;

  const report: ReconReport = {
    nightDate,
    runAt: new Date().toISOString(),
    txnCount: txns.length,
    paidCount: paid,
    refundedCount: refunded,
    pendingCount: pending,
    reversedCount: reversed,
    txnTotalCents: txnTotal,
    ledgerTotalCents: ledgerTotal,
    balanced: allBalanced,
    txns: txnRecons,
  };

  db.prepare(
    `INSERT INTO reconciliation(night_date, run_at, txn_total_cents, ledger_total_cents,
       paid_count, refunded_count, pending_count, reversed_count, balanced, detail_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    nightDate,
    report.runAt,
    txnTotal,
    ledgerTotal,
    paid,
    refunded,
    pending,
    reversed,
    allBalanced ? 1 : 0,
    JSON.stringify(report)
  );

  return report;
}
