import express from 'express';
import { WEBHOOK_TOKEN, type CallbackPayload } from '../domain/types.js';

/**
 * 假的第三方支付服务（独立进程/端口）。
 * 它只负责"按要求把回调推给业务方 webhook"，故障模式由调用方在投递时声明。
 * 也提供一个手动推送接口，方便手工演练。
 */
export function createMockPayApp(webhookUrl: string) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/', (_req, res) => {
    res.json({ service: 'mock-payment', webhookUrl });
  });

  /**
   * 手动推送一条回调。
   * body: CallbackPayload & { simulateTimeout?: boolean }
   */
  app.post('/push', async (req, res) => {
    const body = req.body as CallbackPayload & { simulateTimeout?: boolean };
    try {
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Token': WEBHOOK_TOKEN,
        },
        body: JSON.stringify(body),
        // 让超时场景尽快失败，而不是长时间挂起
        signal: body.simulateTimeout ? AbortSignal.timeout(150) : undefined,
      });
      const text = await resp.text();
      res.status(200).json({ delivered: true, upstreamStatus: resp.status, upstreamBody: text });
    } catch (err) {
      res.status(504).json({ delivered: false, error: (err as Error).message });
    }
  });

  return app;
}
