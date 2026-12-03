import { openDb, setDefaultDb } from '../db/db.js';
import { DB_PATH } from '../config.js';
import { seedAll } from '../domain/seed.js';
import { centsToYuan } from '../domain/money.js';

const db = openDb(DB_PATH);
setDefaultDb(db);

const result = seedAll();
console.log('==== 演练数据已生成 ====');
console.log(`船只: ${result.boatCount} 条`);
console.log(`过磅单: ${result.slipCount} 张（其中整单退回 ${result.returnedSlipCount} 张，不产生货款）`);
console.log(`交易/支付单: ${result.txnCount} 笔`);
const totalRow = db
  .prepare('SELECT COALESCE(SUM(gross_amount_cents),0) s FROM txn')
  .get() as { s: number };
console.log(`货款合计: ${centsToYuan(totalRow.s)} 元`);
console.log(`数据库: ${DB_PATH}`);
