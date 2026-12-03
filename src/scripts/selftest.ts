import { distributeByRatio, apportionByWeight, pctOf, centsToYuan } from '../domain/money.js';

// 1) 合伙分成：零头归船主，和恒等
const parts = [
  { key: 'OWNER', bp: 6000 },
  { key: 'CREW1', bp: 2000 },
  { key: 'CREW2', bp: 2000 },
];
let allOk = true;
for (const total of [100, 101, 99, 1234567, 333, 7, 1]) {
  const r = distributeByRatio(total, parts, 'OWNER');
  const sum = r.reduce((s, x) => s + x.amount, 0);
  const ok = sum === total;
  allOk = allOk && ok;
  console.log('distribute total=', total, r.map((x) => x.amount).join(','), 'sum=', sum, ok ? 'OK' : 'FAIL');
}

// 2) 大余数分摊：和恒等
for (const total of [10000, 10001, 9999, 555]) {
  const w = [3000, 5000, 2000];
  const a = apportionByWeight(total, w);
  const sum = a.reduce((s, x) => s + x, 0);
  const ok = sum === total;
  allOk = allOk && ok;
  console.log('apportion total=', total, a.join(','), 'sum=', sum, ok ? 'OK' : 'FAIL');
}

// 3) 比例之和不为 10000 应抛错
try {
  distributeByRatio(100, [{ key: 'a', bp: 5000 }], 'a');
  console.log('ratio guard FAIL');
  allOk = false;
} catch {
  console.log('ratio guard OK');
}

// 4) 零头归属方不在名单应抛错
try {
  distributeByRatio(100, parts, 'NOBODY');
  console.log('owner guard FAIL');
  allOk = false;
} catch {
  console.log('owner guard OK');
}

console.log('pctOf(12345, 300)=', pctOf(12345, 300), centsToYuan(pctOf(12345, 300)));
console.log(allOk ? 'ALL MONEY INVARIANTS OK' : 'MONEY INVARIANT FAILURE');
