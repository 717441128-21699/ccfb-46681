import type { CallbackPayload, CallbackEventType } from '../domain/types.js';

export type FaultMode = 'normal' | 'duplicate' | 'out_of_order' | 'timeout_then_retry';

export interface DeliveryPlan {
  paymentNo: string;
  amountCents: number;
  mode: FaultMode;
}

export interface DeliveryAttempt {
  paymentNo: string;
  eventNo: string;
  eventType: CallbackEventType;
  attempt: number;
  timedOut: boolean;
  duplicate: boolean;
  status: number | null;
  result: string;
}

export interface DeliveryOutcome {
  paymentNo: string;
  mode: FaultMode;
  attempts: DeliveryAttempt[];
}

const SLEEP = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 生成某支付单在指定故障模式下的事件序列（含重复/乱序） */
function buildPayloads(plan: DeliveryPlan): {
  payload: CallbackPayload;
  duplicate: boolean;
  willTimeoutFirst: boolean;
}[] {
  const base = plan.paymentNo;
  const t = '2026-12-04T01:00:00.000Z';
  const success: CallbackPayload = {
    paymentNo: base,
    eventNo: 'EVT-0001',
    eventType: 'payment.succeeded',
    amountCents: plan.amountCents,
    occurredAt: t,
  };
  const refund: CallbackPayload = {
    paymentNo: base,
    eventNo: 'EVT-0002',
    eventType: 'payment.refunded',
    amountCents: plan.amountCents,
    occurredAt: '2026-12-04T01:20:00.000Z',
  };

  switch (plan.mode) {
    case 'normal':
      return [{ payload: success, duplicate: false, willTimeoutFirst: false }];
    case 'duplicate':
      return [
        { payload: success, duplicate: false, willTimeoutFirst: false },
        { payload: success, duplicate: true, willTimeoutFirst: false },
        { payload: success, duplicate: true, willTimeoutFirst: false },
      ];
    case 'out_of_order':
      // 先推退款（EVT-0002），再推成功（EVT-0001），制造乱序
      return [
        { payload: refund, duplicate: false, willTimeoutFirst: false },
        { payload: success, duplicate: false, willTimeoutFirst: false },
      ];
    case 'timeout_then_retry':
      // 第一次超时（请求未到达/未响应），重试同一个事件
      return [
        { payload: success, duplicate: false, willTimeoutFirst: true },
        { payload: success, duplicate: false, willTimeoutFirst: false },
      ];
  }
}

/**
 * 按计划把回调投递到 webhook。
 * @param post 实际发送函数，返回 HTTP 状态码；抛错或超时由本引擎捕获并触发重试
 */
export async function deliverPlan(
  plan: DeliveryPlan,
  post: (p: CallbackPayload, opts: { simulateTimeout: boolean }) => Promise<number>
): Promise<DeliveryOutcome> {
  const steps = buildPayloads(plan);
  const attempts: DeliveryAttempt[] = [];

  for (const step of steps) {
    const maxAttempts = step.willTimeoutFirst ? 2 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const simulateTimeout = step.willTimeoutFirst && attempt === 1;
      let status: number | null = null;
      let result = 'ok';
      try {
        status = await post(step.payload, { simulateTimeout });
        result = `HTTP ${status}`;
      } catch (err) {
        result = `ERROR: ${(err as Error).message}`;
        status = null;
      }
      attempts.push({
        paymentNo: plan.paymentNo,
        eventNo: step.payload.eventNo,
        eventType: step.payload.eventType,
        attempt,
        timedOut: simulateTimeout,
        duplicate: step.duplicate,
        status,
        result,
      });
      if (status === 200) break;
      await SLEEP(30);
    }
  }

  return { paymentNo: plan.paymentNo, mode: plan.mode, attempts };
}
