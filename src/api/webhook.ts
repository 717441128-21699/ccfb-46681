import type { Request, Response } from 'express';
import { ingestCallback } from '../domain/payment.js';
import { WEBHOOK_TOKEN } from '../domain/types.js';
import type { CallbackPayload } from '../domain/types.js';

/** 第三方支付回调入口：鉴权 + 去重/乱序安全落账 */
export function paymentCallback(req: Request, res: Response): void {
  const token = req.header('X-Webhook-Token');
  if (token !== WEBHOOK_TOKEN) {
    res.status(401).json({ error: '非法回调来源' });
    return;
  }
  const body = req.body as Partial<CallbackPayload> & { simulateTimeout?: boolean };
  if (!body || !body.paymentNo || !body.eventNo || !body.eventType || body.amountCents == null) {
    res.status(400).json({ error: '回调字段不完整' });
    return;
  }
  // 演练故障注入：假支付要求模拟"推一半超时"时，先不响应
  if (body.simulateTimeout === true) {
    // 不返回任何响应，模拟连接超时；客户端会重试
    return;
  }

  try {
    const occurredAt = body.occurredAt ?? new Date().toISOString();
    const result = ingestCallback({
      paymentNo: body.paymentNo!,
      eventNo: body.eventNo!,
      eventType: body.eventType!,
      amountCents: body.amountCents!,
      occurredAt,
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    res.status(422).json({ ok: false, error: (err as Error).message });
  }
}
