import { getDb, makeId, withTx } from '../db/db.js';
import { getCurrentPlanLines } from './settlement.js';
import type { Cents } from './money.js';

export interface ReversalResult {
  reversalId: string;
  txnId: string;
  oldPlanId: string;
  newPlanId: string;
  reversedLines: { partyName: string; amountCents: Cents }[];
}

/**
 * 争议处理：整笔冲正后重新分账。
 * - 仅对已支付(paid)交易开放；
 * - 旧的当前分账计划整体红字反向（entry_kind=reversal），保留留痕；
 * - 重新生成 version+1 的新计划并切为当前；
 * - 按新计划重新入正分账。全过程分录之和仍为 0 净额守恒（红冲 + 新分账）。
 */
export function reverseAndResplit(txnId: string, reason: string): ReversalResult {
  return withTx(() => {
    const db = getDb();
    const txn = db.prepare('SELECT * FROM txn WHERE id = ?').get(txnId) as
      | { id: string; status: string; gross_amount_cents: number }
      | undefined;
    if (!txn) throw new Error(`交易不存在: ${txnId}`);
    if (txn.status !== 'paid') {
      throw new Error(`只有已支付交易可以冲正，当前状态: ${txn.status}`);
    }

    const { planId: oldPlanId, lines: oldLines } = getCurrentPlanLines(txnId);
    const now = new Date().toISOString();
    const reversalId = makeId('REV', `${txnId}-${Date.now() % 100000}`);

    // 1) 旧计划红冲（负号），仅冲正尚未被红冲过的 split
    const reversedLines: ReversalResult['reversedLines'] = [];
    for (const l of oldLines) {
      db.prepare(
        `INSERT INTO ledger_entry(txn_id, payment_no, party_type, party_id, party_name,
           amount_cents, entry_kind, plan_id, created_at)
         VALUES (?, NULL, ?, ?, ?, ?, 'reversal', ?, ?)`
      ).run(txnId, l.partyType, l.partyId, l.partyName, -l.amountCents, oldPlanId, now);
      reversedLines.push({ partyName: l.partyName, amountCents: -l.amountCents });
    }

    // 2) 旧计划下线
    db.prepare('UPDATE split_plan SET is_current = 0 WHERE id = ?').run(oldPlanId);

    // 3) 复制为新版本计划并切当前（金额结构不变；真实场景可在此调整分账规则）
    const nextVersion = (
      db.prepare('SELECT COALESCE(MAX(version),0) m FROM split_plan WHERE txn_id = ?').get(txnId) as {
        m: number;
      }
    ).m + 1;
    const newPlanId = makeId('PLAN', `${txnId}-v${nextVersion}`);
    db.prepare(
      `INSERT INTO split_plan(id, txn_id, version, is_current, created_at)
       VALUES (?, ?, ?, 1, ?)`
    ).run(newPlanId, txnId, nextVersion, now);

    oldLines.forEach((l, i) => {
      db.prepare(
        `INSERT INTO split_plan_line(id, plan_id, party_type, party_id, party_name, amount_cents, seq)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        makeId('SPL', `${newPlanId}-${i + 1}`),
        newPlanId,
        l.partyType,
        l.partyId,
        l.partyName,
        l.amountCents,
        i
      );
    });

    // 4) 按新计划重新入正分账
    for (const l of oldLines) {
      db.prepare(
        `INSERT INTO ledger_entry(txn_id, payment_no, party_type, party_id, party_name,
           amount_cents, entry_kind, plan_id, created_at)
         VALUES (?, NULL, ?, ?, ?, ?, 'split', ?, ?)`
      ).run(txnId, l.partyType, l.partyId, l.partyName, l.amountCents, newPlanId, now);
    }

    db.prepare(
      `INSERT INTO reversal(id, txn_id, old_plan_id, new_plan_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(reversalId, txnId, oldPlanId, newPlanId, reason, now);

    return { reversalId, txnId, oldPlanId, newPlanId, reversedLines };
  });
}
