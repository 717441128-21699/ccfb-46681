import { centsToYuan, formatKg, type Cents } from './money.js';
import { FISH_CLASS_LABEL, PARTY_TYPE_LABEL, type PartyType } from './types.js';
import type { BoatNightSettlement } from './settlement.js';
import type { ReconReport, TxnRecon } from './reconciliation.js';
import type { DeliveryOutcome } from '../mockpay/delivery.js';

const LINE = '─'.repeat(78);
const THICK = '═'.repeat(78);

/** 把 ISO 时间转成本地墙钟 "YYYY-MM-DD HH:mm:ss"（场景为本地凌晨，不显示 UTC 的 Z） */
export function localDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes()
  )}:${p(d.getSeconds())}`;
}

function title(s: string): string {
  return `\n${THICK}\n${s}\n${THICK}`;
}

function partyLabel(type: PartyType): string {
  return PARTY_TYPE_LABEL[type];
}

/** 打印一整张过磅单的明细（扣水、退筐、净重、单价、行货款） */
export function printSlipDetail(
  slip: { id: string; boat_id: string; seq_in_night: number; weighed_at: string; status: string },
  lines: Array<{
    species: string;
    grade: string;
    fish_class: 'live' | 'chilled';
    gross_grams: number;
    return_grams: number;
    water_bp: number;
    net_grams: number;
    price_cents_per_kg: number;
    line_amount_cents: number;
  }>
): void {
  console.log(
    `\n  过磅单 ${slip.id}（船 ${slip.boat_id} 第${slip.seq_in_night}卸，${localDateTime(slip.weighed_at)}，状态 ${slip.status}）`
  );
  console.log(
    '    品种       等级 类别   毛重        退回        扣水   净重        单价(元/kg)  行货款(元)'
  );
  for (const l of lines) {
    console.log(
      `    ${l.species.padEnd(8, '　')} ${l.grade.padEnd(2)} ${FISH_CLASS_LABEL[l.fish_class].padEnd(
        4,
        '　'
      )} ${formatKg(l.gross_grams).padStart(10)} ${formatKg(l.return_grams).padStart(10)} ` +
        `${(l.water_bp / 100).toFixed(2)}% ${formatKg(l.net_grams).padStart(10)} ` +
        `${(l.price_cents_per_kg / 100).toFixed(2).padStart(10)}  ${centsToYuan(l.line_amount_cents).padStart(11)}`
    );
  }
}

/** 打印单笔分账明细，并校验分录之和=货款 */
export function printSplit(
  txnId: string,
  gross: Cents,
  planLines: BoatNightSettlement['plans'][number]['lines']
): void {
  const sum = planLines.reduce((s, l) => s + l.amountCents, 0);
  console.log(`\n  交易 ${txnId}  货款 ${centsToYuan(gross)} 元`);
  for (const l of planLines) {
    console.log(
      `    - ${partyLabel(l.partyType).padEnd(10)} ${l.partyName.padEnd(10)} ${centsToYuan(
        l.amountCents
      ).padStart(12)} 元`
    );
  }
  const ok = sum === gross;
  console.log(
    `    分账合计 ${centsToYuan(sum)} 元  ${ok ? '✓ 与货款一致' : '✗ 不平！差 ' + centsToYuan(gross - sum)}`
  );
}

/** 打印一条船整晚的结算（船主净收入口径） */
export function printBoatNight(rep: BoatNightSettlement, boatName: string): void {
  console.log(`\n  ▶ 船 ${rep.boatId} ${boatName}（当晚 ${rep.txnCount} 笔交易）`);
  console.log(
    `    货值合计 ${centsToYuan(rep.grossTotalCents)} | 管理费 ${centsToYuan(
      rep.managementTotalCents
    )} | 冰钱 ${centsToYuan(rep.iceTotalCents)} | 油款 ${centsToYuan(rep.oilTotalCents)}`
  );
  for (const plan of rep.plans) {
    printSplit(plan.txnId, plan.gross, plan.lines);
  }
  console.log(
    `    ★ 船主整晚净收入（扣完管理费/冰/油并按协议分后归船主部分）: ${centsToYuan(
      rep.ownerNetCents
    )} 元`
  );
}

/** 打印回调投递过程（重复/乱序/超时重试可见） */
export function printDelivery(outcome: DeliveryOutcome): void {
  console.log(`\n  支付单 ${outcome.paymentNo} 故障模式【${modeLabel(outcome.mode)}】`);
  for (const a of outcome.attempts) {
    const tags = [
      a.attempt > 1 ? `第${a.attempt}次` : '首次',
      a.timedOut ? '模拟超时' : '',
      a.duplicate ? '重复推送' : '',
    ]
      .filter(Boolean)
      .join('/');
    console.log(
      `    事件 ${a.eventNo} ${a.eventType.padEnd(18)} [${tags}] -> ${a.result}`
    );
  }
}

function modeLabel(mode: DeliveryOutcome['mode']): string {
  return (
    {
      normal: '正常',
      duplicate: '重复推送',
      out_of_order: '乱序(先退款后成功)',
      timeout_then_retry: '推一半超时后重试',
    }[mode] ?? mode
  );
}

/** 打印全晚对账报告 */
export function printRecon(rep: ReconReport): void {
  console.log(title('对账结果'));
  console.log(
    `交易日 ${rep.nightDate}｜交易 ${rep.txnCount} 笔｜已付 ${rep.paidCount}｜退款 ${rep.refundedCount}｜待付 ${rep.pendingCount}｜冲正 ${rep.reversedCount}`
  );
  console.log(
    `已付货款合计 ${centsToYuan(rep.txnTotalCents)} 元，账本净额合计 ${centsToYuan(
      rep.ledgerTotalCents
    )} 元`
  );
  console.log(
    rep.balanced ? '✓ 总账平衡，逐笔分账之和与货款完全一致' : '✗ 存在不平账目，见下方明细'
  );

  const bad = rep.txns.filter((t) => !t.balanced || t.problems.length > 0);
  if (bad.length > 0) {
    console.log('\n  异常交易:');
    for (const t of bad) printTxnRecon(t);
  }

  // 回调去重统计
  const dupTotal = rep.txns.reduce((s, t) => s + t.duplicateEvents, 0);
  console.log(`\n  回调事件共 ${rep.txns.reduce((s, t) => s + t.eventCount, 0)} 条，其中重复推送被去重 ${dupTotal} 次（均未重复入账）`);
  console.log(LINE);
}

export function printTxnRecon(t: TxnRecon): void {
  console.log(
    `  ${t.txnId} [${t.status}] 货款 ${centsToYuan(t.grossCents)} 账本净额 ${centsToYuan(
      t.ledgerSumCents
    )} 应有 ${centsToYuan(t.expectedLedgerCents)} ${t.balanced ? '✓' : '✗'} ${t.problems.join('；')}`
  );
}

export function sectionHeader(s: string): void {
  console.log(title(s));
}
