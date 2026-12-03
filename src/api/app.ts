import express from 'express';
import { apiRouter } from './routes.js';
import { paymentCallback } from './webhook.js';

/** 业务 API 应用（含第三方支付回调入口） */
export function createApiApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/', (_req, res) => {
    res.json({ service: 'fishing-port-settlement', endpoints: '/api/...' });
  });

  app.use('/api', apiRouter);
  app.post('/api/payments/callback', paymentCallback);

  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      res.status(500).json({ error: err.message });
    }
  );
  return app;
}
