import { openDb, setDefaultDb, getDb } from '../db/db.js';
import { deleteDatabaseFiles } from '../db/reset.js';
import { DB_PATH, API_PORT, MOCKPAY_PORT, NIGHT_DATE, WEBHOOK_PATH } from '../config.js';
import { seedAll } from '../domain/seed.js';
import { settleBoatNight, type BoatNightSettlement } from '../domain/settlement.js';
import { getPaymentByNo } from '../domain/payment.js';
import { reconcile } from '../domain/reconciliation.js';
import { reverseAndResplit } from '../domain/reversal.js';
import { createApiApp } from '../api/app.js';
import { createMockPayApp } from '../mockpay/server.js';
import { deliverPlan, type DeliveryPlan, type FaultMode } from '../mockpay/delivery.js';
import {
  sectionHeader,
  printSlipDetail,
  printBoatNight,
  printDelivery,
  printRecon,
  printTxnRecon,
  localDateTime,
} from '../domain/format.js';
import { centsToYuan } from '../domain/money.js';
import type { CallbackPayload } from '../domain/types.js';

async function main(): Promise<void> {
  // 1) 全新本地库（先删干净，避免残留 WAL/连接导致唯一约束冲突）
  deleteDatabaseFiles();
  const db = openDb(DB_PATH);
  setDefaultDb(db);

  sectionHeader('第 1 步：生成一整晚基础数据（合伙协议 / 扣水率 / 整点挂牌价 / 过磅单 / 支付单）');
  const seeded = seedAll();
  console.log(
    `船 ${seeded.boatCount} 条｜过磅单 ${seeded.slipCount} 张（整单退回 ${seeded.returnedSlipCount} 张）｜交易 ${seeded.txnCount} 笔`
  );

  // 2) 起业务 API 与假支付服务（真实 HTTP 回调）；保存真正的 http.Server 以便关闭
  const apiApp = createApiApp();
  const mockApp = createMockPayApp(`http://localhost:${API_PORT}${WEBHOOK_PATH}`);
  const apiServer = await new Promise<import('node:http').Server>((resolve) => {
    const srv = apiApp.listen(API_PORT, () => resolve(srv));
  });
  const mockServer = await new Promise<import('node:http').Server>((resolve) => {
    const srv = mockApp.listen(MOCKPAY_PORT, () => resolve(srv));
  });
  process.stdout.write(`两个 HTTP 服务已就绪（API ${API_PORT} / 假支付 ${MOCKPAY_PORT}）\n`);

  const post = (payload: CallbackPayload, opts: { simulateTimeout: boolean }) =>
    fetch(`http://localhost:${MOCKPAY_PORT}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, simulateTimeout: opts.simulateTimeout }),
    }).then(async (resp) => {
      const data = (await resp.json()) as { upstreamStatus?: number; error?: string };
      if (!resp.ok || data.upstreamStatus !== 200) {
        throw new Error(data.error ?? `mock push failed ${resp.status}`);
      }
      return data.upstreamStatus ?? resp.status;
    });

  try {
    // 3) 打印部分过磅单（活鱼/冰鲜不同扣水、退筐冲减）
    sectionHeader('第 2 步：过磅单明细（活鱼/冰鲜不同扣水比例，当场退筐冲掉不计货款）');
    const sampleSlips = getDb()
      .prepare('SELECT * FROM weigh_slip ORDER BY id LIMIT 4')
      .all() as Array<{
      id: string;
      boat_id: string;
      seq_in_night: number;
      weighed_at: string;
      status: string;
    }>;
    for (const slip of sampleSlips) {
      const lines = getDb()
        .prepare('SELECT * FROM weigh_slip_line WHERE slip_id = ? ORDER BY id')
        .all(slip.id) as Parameters<typeof printSlipDetail>[1];
      printSlipDetail(slip, lines);
    }
    const returned = getDb()
      .prepare("SELECT COUNT(*) c FROM weigh_slip WHERE status='returned'")
      .get() as { c: number };
    console.log(`\n  当晚整单退回 ${returned.c} 张，均未生成交易货款。`);

    // 4) 逐条船结算整晚（冰/油各算一次再摊到各笔；零头归船主）
    sectionHeader('第 3 步：整晚分账（冰钱/油款按实际用量算一次后摊到各笔，零头归船主）');
    const boatIds = (getDb().prepare('SELECT id, name FROM boat ORDER BY id').all() as Array<{
      id: string;
      name: string;
    }>);
    const settlements: BoatNightSettlement[] = [];
    for (const b of boatIds) {
      const rep = settleBoatNight(b.id, NIGHT_DATE);
      settlements.push(rep);
    }
    // 终端只详打前 3 条船，避免刷屏；其余给汇总
    for (const rep of settlements.slice(0, 3)) {
      const boat = boatIds.find((b) => b.id === rep.boatId)!;
      printBoatNight(rep, boat.name);
    }
    let grossAll = 0;
    let ownerNetAll = 0;
    for (const rep of settlements) {
      grossAll += rep.grossTotalCents;
      ownerNetAll += rep.ownerNetCents;
    }
    console.log(
      `\n  其余 ${settlements.length - 3} 条船分账结构相同。全晚货值 ${centsToYuan(
        grossAll
      )} 元，船主净收入合计 ${centsToYuan(ownerNetAll)} 元。`
    );

    // 5) 回调故障演练：把支付单按确定性规则分到四种模式
    sectionHeader('第 4 步：第三方支付回调演练（重复 / 乱序 / 推一半超时 / 正常，含一笔退款）');
    const paymentNos = seeded.paymentNos;
    const modes: FaultMode[] = ['normal', 'duplicate', 'out_of_order', 'timeout_then_retry'];
    const plans: DeliveryPlan[] = paymentNos.map((no, i) => {
      const amount = getPaymentByNo(no).amount_cents;
      // 循环分配，保证四种模式都出现；第 3 个固定为乱序退款样本
      const mode = modes[i % modes.length]!;
      return { paymentNo: no, amountCents: amount, mode };
    });

    const outcomes = [];
    for (const [planIdx, plan] of plans.entries()) {
      process.stdout.write(
        `  [${planIdx + 1}/${plans.length}] 投递 ${plan.paymentNo} 模式=${plan.mode} ... `
      );
      const outcome = await deliverPlan(plan, post);
      outcomes.push(outcome);
      process.stdout.write(`完成（${outcome.attempts.length} 次尝试）\n`);
      printDelivery(outcome);
      // 乱序样本：再补一条退款，验证"成功后再退款"也能正确落到 refunded
      if (plan.mode === 'out_of_order') {
        const refund: CallbackPayload = {
          paymentNo: plan.paymentNo,
          eventNo: 'EVT-0003',
          eventType: 'payment.refunded',
          amountCents: plan.amountCents,
          occurredAt: '2026-12-04T02:00:00.000Z',
        };
        await post(refund, { simulateTimeout: false });
        console.log(`    补充事件 EVT-0003 payment.refunded -> 该单最终应为 refunded`);
      }
    }

    // 6) 展示一个被去重的支付单的事件台账
    sectionHeader('第 5 步：回调去重与乱序台账（以重复推送样本为例）');
    const dupSample = outcomes.find((o) => o.mode === 'duplicate');
    if (dupSample) {
      const evts = getDb()
        .prepare('SELECT event_no, event_type, duplicate_count, received_at FROM payment_event WHERE payment_no = ? ORDER BY id')
        .all(dupSample.paymentNo);
      console.log(`  支付单 ${dupSample.paymentNo} 事件台账：`);
      for (const e of evts as Array<{
        event_no: string;
        event_type: string;
        duplicate_count: number;
        received_at: string;
      }>) {
        console.log(
          `    ${e.event_no} ${e.event_type.padEnd(18)} 重复次数=${e.duplicate_count} 接收于 ${localDateTime(e.received_at)}`
        );
      }
      const pay = getPaymentByNo(dupSample.paymentNo);
      console.log(`  最终支付态：${pay.state}（重复回调没有产生重复分账）`);
    }

    // 7) 争议冲正：挑一笔已付交易整笔红冲再重新分
    sectionHeader('第 6 步：争议处理（整笔冲正后重新分账，留痕可追溯）');
    const paidTxn = getDb()
      .prepare("SELECT id FROM txn WHERE status='paid' ORDER BY id LIMIT 1")
      .get() as { id: string };
    const beforeSum = getDb()
      .prepare('SELECT COALESCE(SUM(amount_cents),0) s FROM ledger_entry WHERE txn_id=?')
      .get(paidTxn.id) as { s: number };
    const rev = reverseAndResplit(paidTxn.id, '鱼贩对等级定价有异议，整笔冲正后按复核价重新分账');
    const afterSum = getDb()
      .prepare('SELECT COALESCE(SUM(amount_cents),0) s FROM ledger_entry WHERE txn_id=?')
      .get(paidTxn.id) as { s: number };
    console.log(`  交易 ${paidTxn.id} 冲正单号 ${rev.reversalId}`);
    console.log(`  红冲计划 ${rev.oldPlanId} -> 新计划 ${rev.newPlanId}`);
    console.log(
      `  冲正前账本净额 ${centsToYuan(beforeSum.s)}，红冲+重分后净额 ${centsToYuan(
        afterSum.s
      )}（仍等于货款，分录全程留痕）`
    );

    // 8) 全晚对账
    sectionHeader('第 7 步：全晚对账');
    const report = reconcile(NIGHT_DATE);
    printRecon(report);

    // 9) 逐笔列示前若干笔对账结论
    console.log('  逐笔对账（前 8 笔）：');
    for (const t of report.txns.slice(0, 8)) printTxnRecon(t);

    if (!report.balanced) {
      console.error('\n✗ 对账未平，演练失败');
      process.exitCode = 1;
    } else {
      console.log('\n✓ 演练完成：所有分账之和严格等于货款，重复/乱序/超时回调均被正确处理。');
    }
  } finally {
    await Promise.all([
      new Promise<void>((r) => apiServer.close(() => r())),
      new Promise<void>((r) => mockServer.close(() => r())),
    ]);
    process.stdout.write('两个 HTTP 服务已关闭。\n');
  }
}

main()
  .then(() => {
    // 显式退出，避免 fetch 的 keep-alive 连接句柄让进程驻留
    process.exit(process.exitCode ?? 0);
  })
  .catch((err) => {
    console.error('演练异常：', err);
    process.exit(1);
  });
