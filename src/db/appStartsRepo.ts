import os from "os";
import type { ResultSetHeader, RowDataPacket } from "mysql2";
import { log } from "../logger";
import { pool } from "./pool";

/**
 * Un registro por arranque del proceso, para saber si se cayo. Un apagado
 * ordenado (SIGTERM: deploy, docker compose up -d) queda "apagado"; si el
 * proceso muere sin avisar (falta de memoria, kill -9) la fila deja de
 * actualizar last_seen_at y se cuenta como "caido".
 */

const HEARTBEAT_MS = 60_000;
// Sin latido por este tiempo, la fila "corriendo" es de un proceso muerto.
const STALE_MS = 3 * HEARTBEAT_MS;

export interface RestartsSummary {
  days: number;
  starts: number;
  crashes: number;
  lastCrashAt: Date | null;
  startedAt: Date | null;
}

let currentId: number | null = null;
let timer: NodeJS.Timeout | null = null;

/** Marca como caidos los procesos que dejaron de latir. Devuelve cuantos. */
async function markCrashed(now: Date): Promise<number> {
  const [result] = await pool.query<ResultSetHeader>(
    "UPDATE app_starts SET status = 'caido' WHERE status = 'corriendo' AND last_seen_at < ?",
    [new Date(now.getTime() - STALE_MS)]
  );
  return result.affectedRows;
}

export async function recordStart(now = new Date()): Promise<number> {
  const crashed = await markCrashed(now);
  if (crashed > 0) log.warn("app: el proceso anterior se cayo sin apagarse", { crashed });
  const [result] = await pool.query<ResultSetHeader>(
    "INSERT INTO app_starts (started_at, last_seen_at, stopped_at, status, host) VALUES (?, ?, NULL, 'corriendo', ?)",
    [now, now, os.hostname().slice(0, 64)]
  );
  currentId = result.insertId;
  timer = setInterval(() => {
    pool.query("UPDATE app_starts SET last_seen_at = ? WHERE id = ?", [new Date(), currentId]).catch((err) =>
      log.warn("app: no se pudo registrar el latido", { error: String(err) })
    );
  }, HEARTBEAT_MS);
  timer.unref();
  return currentId;
}

export async function recordStop(now = new Date()): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  if (currentId === null) return;
  await pool.query("UPDATE app_starts SET status = 'apagado', stopped_at = ?, last_seen_at = ? WHERE id = ?", [now, now, currentId]);
  currentId = null;
}

/** Arranques y caidas de los ultimos `days` dias. */
export async function restartsSummary(now = new Date(), days = 7): Promise<RestartsSummary> {
  const since = new Date(now.getTime() - days * 86_400_000);
  const stale = new Date(now.getTime() - STALE_MS);
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS starts,
            COALESCE(SUM(status = 'caido' OR (status = 'corriendo' AND last_seen_at < ?)), 0) AS crashes,
            MAX(CASE WHEN status = 'caido' OR (status = 'corriendo' AND last_seen_at < ?) THEN last_seen_at END) AS last_crash
       FROM app_starts WHERE started_at >= ?`,
    [stale, stale, since]
  );
  const [cur] = currentId === null ? [[]] : await pool.query<RowDataPacket[]>("SELECT started_at FROM app_starts WHERE id = ?", [currentId]);
  const r = rows[0];
  return {
    days,
    starts: Number(r.starts),
    crashes: Number(r.crashes),
    lastCrashAt: r.last_crash ? new Date(r.last_crash) : null,
    startedAt: (cur as RowDataPacket[])[0]?.started_at ?? null,
  };
}
