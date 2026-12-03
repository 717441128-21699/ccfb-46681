import path from 'node:path';

export const ROOT = process.cwd();
export const DATA_DIR = path.join(ROOT, 'data');
export const DB_PATH = path.join(DATA_DIR, 'wharf.db');

export const API_PORT = Number(process.env.API_PORT ?? 4000);
export const MOCKPAY_PORT = Number(process.env.MOCKPAY_PORT ?? 4100);

/** 演练当晚归属日期（凌晨回港，归到前一天的交易日） */
export const NIGHT_DATE = '2026-12-03';

export const WEBHOOK_PATH = '/api/payments/callback';
export { WEBHOOK_TOKEN } from './domain/types.js';
