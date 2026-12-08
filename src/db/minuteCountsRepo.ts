import type { RowDataPacket } from "mysql2";
import { pool } from "./pool";

/**
 * Contadores por minuto de lo ingerido (ver ingest_minute_counts en
 * db/schema.ts). Los escribe la ingesta; los leen la base semana_referencia
 * (proporcion con link de hoy), el respaldo local de las referencias y el
 * grafico del Panel.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

type Db = { query: typeof pool.query };

export interface MinuteCount {
  total: number;
  withLink: number;
  // Por politica: SMS con link que tomo y puede visitar.
  matched: Map<number, number>;
}

/** Acumulador en memoria de una ventana (minuto UTC en ms -> conteos). */
export class MinuteCounter {
  private readonly minutes = new Map<number, MinuteCount>();

  constructor(private readonly range: { start: Date; end: Date }) {}

  add(edrDate: Date, withLink: boolean, policyId: number | null): void {
    const t = edrDate.getTime();
    // El solape de la consulta (antes del inicio) es de la ventana anterior.
    if (t < this.range.start.getTime() || t >= this.range.end.getTime()) return;
    const minute = Math.floor(t / MINUTE_MS) * MINUTE_MS;
    let c = this.minutes.get(minute);
    if (!c) {
      c = { total: 0, withLink: 0, matched: new Map() };
      this.minutes.set(minute, c);
    }
    c.total++;
    if (withLink) c.withLink++;
    if (policyId !== null) c.matched.set(policyId, (c.matched.get(policyId) ?? 0) + 1);
  }

  /** Minutos enteros de la ventana (un minuto partido quedaria contado a medias). */
  rows(): [number, MinuteCount][] {
    const first = Math.ceil(this.range.start.getTime() / MINUTE_MS) * MINUTE_MS;
    const last = Math.floor(this.range.end.getTime() / MINUTE_MS) * MINUTE_MS; // excluido
    const out: [number, MinuteCount][] = [];
    for (let m = first; m < last; m += MINUTE_MS) {
      out.push([m, this.minutes.get(m) ?? { total: 0, withLink: 0, matched: new Map() }]);
    }
    return out;
  }
}

/**
 * Escribe los minutos de la ventana (pisa lo que habia: mismo rango, mismo
 * valor). `policyIds` = las politicas activas durante la ventana: cada una
 * queda con fila en cada minuto, aunque no haya tomado nada.
 */
export async function saveMinuteCounts(counter: MinuteCounter, policyIds: number[], now: Date, db: Db = pool): Promise<void> {
  const rows = counter.rows();
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await db.query(
      `INSERT INTO ingest_minute_counts (minute_start, total, with_link, policy_id, matched, updated_at) VALUES ?
       ON DUPLICATE KEY UPDATE total = VALUES(total), with_link = VALUES(with_link), policy_id = NULL,
         matched = 0, updated_at = VALUES(updated_at)`,
      [chunk.map(([m, c]) => [new Date(m), c.total, c.withLink, null, 0, now])]
    );
    if (policyIds.length === 0) continue;
    // Reingestar con otras politicas activas: las de antes ya no cuentan en estos minutos.
    await db.query(
      `DELETE FROM ingest_minute_policy_counts WHERE minute_start >= ? AND minute_start <= ? AND policy_id NOT IN (?)`,
      [new Date(chunk[0][0]), new Date(chunk[chunk.length - 1][0]), policyIds]
    );
    await db.query(
      `INSERT INTO ingest_minute_policy_counts (policy_id, minute_start, matched) VALUES ?
       ON DUPLICATE KEY UPDATE matched = VALUES(matched)`,
      [chunk.flatMap(([m, c]) => policyIds.map((id) => [id, new Date(m), c.matched.get(id) ?? 0]))]
    );
  }
}

export interface RangeCounts {
  minutes: number; // minutos con fila (0 = no hay contadores para el rango)
  total: number;
  withLink: number;
  // Minutos del rango en que la politica estaba activa, cuantos SMS llegaron
  // en esos minutos y cuantos tomo ella (la proporcion de la cuota sale de
  // ahi: un cliente que se activa a la tarde no hereda la manana).
  coveredMinutes: number;
  coveredTotal: number;
  eligible: number;
}

/** Suma de [start, end). */
export async function countsBetween(start: Date, end: Date, policyId: number | null, db: Db = pool): Promise<RangeCounts> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS minutes, COALESCE(SUM(m.total), 0) AS total, COALESCE(SUM(m.with_link), 0) AS with_link,
            COUNT(p.policy_id) AS covered_minutes,
            COALESCE(SUM(CASE WHEN p.policy_id IS NOT NULL THEN m.total END), 0) AS covered_total,
            COALESCE(SUM(p.matched), 0) AS eligible
       FROM ingest_minute_counts m
       LEFT JOIN ingest_minute_policy_counts p ON p.policy_id = ? AND p.minute_start = m.minute_start
      WHERE m.minute_start >= ? AND m.minute_start < ?`,
    [policyId ?? 0, start, end]
  );
  const r = rows[0];
  return {
    minutes: Number(r.minutes),
    total: Number(r.total),
    withLink: Number(r.with_link),
    coveredMinutes: Number(r.covered_minutes),
    coveredTotal: Number(r.covered_total),
    eligible: Number(r.eligible),
  };
}

/** Total por hora de un dia (24 valores) o null si no hay contadores ese dia. */
export async function hourlyTotals(dayStart: Date, db: Db = pool): Promise<number[] | null> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT TIMESTAMPDIFF(HOUR, ?, minute_start) AS h, SUM(total) AS n
       FROM ingest_minute_counts WHERE minute_start >= ? AND minute_start < ?
      GROUP BY h`,
    [dayStart, dayStart, new Date(dayStart.getTime() + 24 * HOUR_MS)]
  );
  if (rows.length === 0) return null;
  const hourly = Array.from({ length: 24 }, () => 0);
  for (const r of rows) {
    const h = Number(r.h);
    if (h >= 0 && h < 24) hourly[h] += Number(r.n);
  }
  return hourly;
}
