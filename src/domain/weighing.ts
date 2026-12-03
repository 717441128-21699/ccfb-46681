import { getDb, makeId, withTx } from '../db/db.js';
import {
  applyWaterRate,
  calcLineAmount,
  getPriceAt,
  resolveWaterRate,
} from './pricing.js';
import type { WeighLineInput } from './types.js';

export interface CreatedLine {
  species: string;
  grade: string;
  fishClass: string;
  grossGrams: number;
  returnGrams: number;
  waterBp: number;
  netGrams: number;
  priceCentsPerKg: number;
  lineAmountCents: number;
}

export interface CreatedSlip {
  slipId: string;
  txnId: string;
  lines: CreatedLine[];
  grossAmountCents: number;
  allReturned: boolean;
}

interface SlipRow {
  id: string;
  boat_id: string;
  night_date: string;
  seq_in_night: number;
  weighed_at: string;
  status: string;
  return_reason: string | null;
}

/**
 * 创建过磅单并据其生成一笔交易。
 * 每条过磅单 = 一笔交易；鱼贩当场退回的筐直接从毛重中冲掉，不计入货款。
 */
export function createWeighSlip(
  boatId: string,
  nightDate: string,
  weighedAt: string,
  linesInput: WeighLineInput[]
): CreatedSlip {
  if (linesInput.length === 0) throw new Error('过磅单至少要有一条明细');

  return withTx(() => {
    const db = getDb();
    const boat = db.prepare('SELECT id FROM boat WHERE id = ?').get(boatId);
    if (!boat) throw new Error(`船不存在: ${boatId}`);

    const maxSeq = db
      .prepare(
        `SELECT COALESCE(MAX(seq_in_night), 0) m FROM weigh_slip
         WHERE boat_id = ? AND night_date = ?`
      )
      .get(boatId, nightDate) as { m: number };
    const seq = maxSeq.m + 1;
    const slipId = makeId('SLIP', `${boatId}-${nightDate}-${seq}`.replace(/[^a-zA-Z0-9-]/g, ''));

    db.prepare(
      `INSERT INTO weigh_slip(id, boat_id, night_date, seq_in_night, weighed_at, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?)`
    ).run(slipId, boatId, nightDate, seq, weighedAt, new Date().toISOString());

    const lines: CreatedLine[] = [];
    let slipGross = 0;
    let allReturned = true;

    linesInput.forEach((input, idx) => {
      if (input.grossGrams <= 0) throw new Error('毛重必须为正');
      if (input.returnGrams < 0 || input.returnGrams > input.grossGrams) {
        throw new Error('退回重量必须在 0 到毛重之间');
      }
      const keptGross = input.grossGrams - input.returnGrams;
      const waterBp = resolveWaterRate(input.species, input.fishClass);
      const netGrams = applyWaterRate(keptGross, waterBp);
      const { priceCentsPerKg } = getPriceAt(input.species, input.grade, weighedAt);
      const lineAmount = calcLineAmount(netGrams, priceCentsPerKg);
      slipGross += lineAmount;
      if (keptGross > 0) allReturned = false;

      const lineId = makeId('LINE', `${slipId}-${idx + 1}`);
      db.prepare(
        `INSERT INTO weigh_slip_line(
           id, slip_id, species, grade, fish_class, gross_grams, water_bp,
           net_grams, price_cents_per_kg, line_amount_cents, returned, return_grams)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        lineId,
        slipId,
        input.species,
        input.grade,
        input.fishClass,
        input.grossGrams,
        waterBp,
        netGrams,
        priceCentsPerKg,
        lineAmount,
        input.returnGrams > 0 ? 1 : 0,
        input.returnGrams
      );

      lines.push({
        species: input.species,
        grade: input.grade,
        fishClass: input.fishClass,
        grossGrams: input.grossGrams,
        returnGrams: input.returnGrams,
        waterBp,
        netGrams,
        priceCentsPerKg,
        lineAmountCents: lineAmount,
      });
    });

    // 整单退回：标记 returned，不产生交易货款
    if (allReturned) {
      db.prepare(
        `UPDATE weigh_slip SET status = 'returned', return_reason = ? WHERE id = ?`
      ).run('全部筐当场退回', slipId);
      return { slipId, txnId: '', lines, grossAmountCents: 0, allReturned: true };
    }

    const txnId = makeId('TXN', slipId.replace('SLIP_', ''));
    db.prepare(
      `INSERT INTO txn(id, slip_id, boat_id, night_date, gross_amount_cents, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending_pay', ?)`
    ).run(txnId, slipId, boatId, nightDate, slipGross, new Date().toISOString());

    return { slipId, txnId, lines, grossAmountCents: slipGross, allReturned: false };
  });
}

export function listSlipsForBoat(boatId: string, nightDate: string): SlipRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM weigh_slip WHERE boat_id = ? AND night_date = ?
       ORDER BY seq_in_night`
    )
    .all(boatId, nightDate) as unknown as SlipRow[];
}

export function getSlip(slipId: string): SlipRow {
  const row = getDb().prepare('SELECT * FROM weigh_slip WHERE id = ?').get(slipId);
  if (!row) throw new Error(`过磅单不存在: ${slipId}`);
  return row as unknown as SlipRow;
}

export function getSlipLines(slipId: string) {
  return getDb()
    .prepare('SELECT * FROM weigh_slip_line WHERE slip_id = ? ORDER BY id')
    .all(slipId);
}
