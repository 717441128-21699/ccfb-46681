import { MOCKPAY_PORT, API_PORT, WEBHOOK_PATH } from '../config.js';
import { createMockPayApp } from '../mockpay/server.js';

const webhookUrl = `http://localhost:${API_PORT}${WEBHOOK_PATH}`;
const app = createMockPayApp(webhookUrl);
app.listen(MOCKPAY_PORT, () => {
  console.log(`假第三方支付服务已启动: http://localhost:${MOCKPAY_PORT}`);
  console.log(`回调将发往: ${webhookUrl}`);
});
