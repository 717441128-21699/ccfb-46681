import { Router, type Request, type Response } from 'express';
import { getDb } from '../db/db.js';
import { addPriceCard, assertOnHour } from '../domain/pricing.js';
import { createWeighSlip } from '../domain/weighing.js';
import { settleBoatNight } from '../domain/settlement.js';
import { reverseAndResplit } from '../domain/reversal.js';
import { reconcile } from '../domain/reconciliation.js';
import { makeId } from '../db/db.js';
import type { WeighLineInput } from '../domain/types.js';

export const apiRouter = Router();

function wrap(fn: (req: Request, res: Response) => void) {
  return (req: Request, res: Response) => {
    try {
      fn(req, res);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  };
}

/** 健康检查 */
apiRouter.get('/health', (_req, res) => {
  res.json({ ok: true });
});

/** 查询船与合伙协议 */
apiRouter.get('/boats', (_req, res) => {
  const boats = getDb()
    .prepare(
      `SELECT b.id, b.name, b.owner_name,
              (SELECT GROUP_CONCAT(p.name || ':' || p.share_bp, '; ')
               FROM partner p JOIN partnership ps ON ps.id=p.partnership_id
               WHERE ps.boat_id=b.id) AS partners
       FROM boat b ORDER BY b.id`
    )
    .all();
  res.json(boats);
});

/** 新增挂牌价（强制整点；非整点直接 400） */
apiRouter.post(
  '/price-cards',
  wrap((req, res) => {
    const { species, grade, effectiveAt, priceCentsPerKg } = req.body ?? {};
    assertOnHour(effectiveAt);
    const id = makeId('PC', `api-${Date.now()}`);
    addPriceCard(id, species, grade, effectiveAt, priceCentsPerKg);
    res.status(201).json({ id, species, grade, effectiveAt, priceCentsPerKg });
  })
);

/** 创建过磅单（自动生成交易；当场退筐在 lines 里给 returnGrams） */
apiRouter.post(
  '/weigh-slips',
  wrap((req, res) => {
    const { boatId, nightDate, weighedAt, lines } = req.body ?? {};
    const created = createWeighSlip(
      boatId,
      nightDate,
      weighedAt,
      lines as WeighLineInput[]
    );
    res.status(201).json(created);
  })
);

/** 查询过磅单及明细 */
apiRouter.get('/weigh-slips/:id', (req, res) => {
  const slip = getDb().prepare('SELECT * FROM weigh_slip WHERE id = ?').get(req.params.id);
  if (!slip) {
    res.status(404).json({ error: '过磅单不存在' });
    return;
  }
  const lines = getDb()
    .prepare('SELECT * FROM weigh_slip_line WHERE slip_id = ? ORDER BY id')
    .all(req.params.id);
  res.json({ slip, lines });
});

/** 结算一条船整晚（生成各笔分账计划） */
apiRouter.post(
  '/settlements/boat-night',
  wrap((req, res) => {
    const { boatId, nightDate } = req.body ?? {};
    const report = settleBoatNight(boatId, nightDate);
    res.status(201).json(report);
  })
);

/** 查询某笔交易当前分账明细 */
apiRouter.get('/transactions/:id/splits', (req, res) => {
  const plan = getDb()
    .prepare('SELECT * FROM split_plan WHERE txn_id = ? AND is_current = 1')
    .get(req.params.id);
  if (!plan) {
    res.status(404).json({ error: '分账计划不存在' });
    return;
  }
  const lines = getDb()
    .prepare('SELECT * FROM split_plan_line WHERE plan_id = ? ORDER BY seq')
    .all(plan!.id as string);
  res.json({ plan, lines });
});

/** 争议：整笔冲正再重新分账 */
apiRouter.post(
  '/transactions/:id/reverse',
  wrap((req, res) => {
    const reason = String(req.body?.reason ?? '争议冲正');
    const result = reverseAndResplit(req.params.id!, reason);
    res.status(201).json(result);
  })
);

/** 全晚对账 */
apiRouter.post(
  '/reconciliations',
  wrap((req, res) => {
    const nightDate = String(req.body?.nightDate ?? '');
    const report = reconcile(nightDate);
    res.status(201).json(report);
  })
);

/** 查看某支付单收到的全部回调事件（含重复计数、接收顺序） */
apiRouter.get('/payments/:paymentNo/events', (req, res) => {
  const events = getDb()
    .prepare('SELECT * FROM payment_event WHERE payment_no = ? ORDER BY id')
    .all(req.params.paymentNo);
  const payment = getDb()
    .prepare('SELECT * FROM payment WHERE payment_no = ?')
    .get(req.params.paymentNo);
  res.json({ payment, events });
});
