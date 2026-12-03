/** 领域类型与常量 */

export type FishClass = 'live' | 'chilled';

export type SlipStatus = 'active' | 'returned';

export type TxnStatus = 'pending_pay' | 'paid' | 'refunded' | 'reversed';

export type PaymentState = 'pending' | 'succeeded' | 'refunded' | 'failed';

export type CallbackEventType =
  | 'payment.succeeded'
  | 'payment.refunded'
  | 'payment.failed';

/** 分账/账本的参与方类型 */
export type PartyType =
  | 'owner'
  | 'crew'
  | 'fee_management' // 码头管理费
  | 'fee_ice' // 冰厂冰钱
  | 'fee_oil'; // 代收油款

export type LedgerEntryKind = 'split' | 'refund' | 'reversal';

export const FISH_CLASSES: FishClass[] = ['live', 'chilled'];

export const FISH_CLASS_LABEL: Record<FishClass, string> = {
  live: '活鱼',
  chilled: '冰鲜',
};

export const PARTY_TYPE_LABEL: Record<PartyType, string> = {
  owner: '船主',
  crew: '船员合伙人',
  fee_management: '码头管理费',
  fee_ice: '冰厂冰钱',
  fee_oil: '代收油款',
};

/** 码头管理费率（万分比），演练固定 3% */
export const MANAGEMENT_FEE_BP = 300;

/** 支付回调共享密钥（演练用固定值） */
export const WEBHOOK_TOKEN = 'dev-wharf-webhook-token';

/** 过磅单行（入参） */
export interface WeighLineInput {
  species: string;
  grade: string;
  fishClass: FishClass;
  grossGrams: number;
  /** 当场退回筐的毛重（克），0 表示无退货 */
  returnGrams: number;
}

/** 回调载荷（第三方支付 -> 我方） */
export interface CallbackPayload {
  paymentNo: string;
  eventNo: string;
  eventType: CallbackEventType;
  amountCents: number;
  occurredAt: string;
}
