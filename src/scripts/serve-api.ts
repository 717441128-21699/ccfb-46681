import { openDb, setDefaultDb } from '../db/db.js';
import { DB_PATH, API_PORT } from '../config.js';
import { createApiApp } from '../api/app.js';

const db = openDb(DB_PATH);
setDefaultDb(db);

const app = createApiApp();
app.listen(API_PORT, () => {
  console.log(`业务 API 已启动: http://localhost:${API_PORT}`);
  console.log(`支付回调入口: POST http://localhost:${API_PORT}/api/payments/callback`);
});
