import { config } from "../config";
import { log, errorMessage } from "../logger";
import { pool } from "../db/pool";
import { lastCompletedScheduledEnd } from "../db/syncRunsRepo";
import { runDueWindows } from "./ingestService";
import { purgeCaptures } from "../captures/repo";

const RETENTION_EVERY_MS = 60 * 60 * 1000;

/** true si `p` termina (bien o mal) antes de `ms`. */
export async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  if (!Number.isFinite(ms)) {
    await p.catch(() => undefined);
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const settled = p.then(
    () => true as const,
    () => true as const
  );
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
const RETENTION_CHUNK = 5000;
const CAPTURE_PURGE_EVERY_MS = 10 * 60 * 1000;

/**
 * Scheduler interno: cada SCHEDULER_TICK_SECONDS se fija si hay ventanas
 * EDR cerradas sin pedir y las ingesta. No ejecuta visitas: solo llena la
 * cola, que los workers drenan a su ritmo. Los ticks nunca se pisan (el
 * proximo se agenda cuando termina el anterior) y entre instancias los
 * coordina el lock de ingesta.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private ticking: Promise<void> | null = null;
  private lastRetentionAt = 0;
  private lastCapturePurgeAt = 0;
  private lastTick: { at: Date; windows: number; caughtUp: boolean | null; error: string | null } | null = null;

  constructor(private readonly onJobsCreated: () => void = () => undefined) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    log.info("scheduler: iniciado", {
      windowMinutes: config.scheduler.windowMinutes,
      tickSeconds: config.scheduler.tickSeconds,
      safetyDelayMinutes: config.scheduler.safetyDelayMinutes,
      overlapMinutes: config.scheduler.overlapMinutes,
    });
    this.schedule(0);
  }

  /**
   * Deja de agendar ticks y espera el que esta corriendo hasta `waitMs`.
   * Devuelve false si la ingesta en curso sigue corriendo al vencer la espera:
   * al apagar no se la espera entera (con el volumen de produccion una ventana
   * tarda 15-20 min y docker mata el proceso a los 30 s). Cortarla es seguro:
   * cada lote es una transaccion, la corrida queda "running" y la marca
   * failInterruptedRuns, y la ventana se vuelve a pedir al arrancar.
   */
  async stop(waitMs = Infinity): Promise<boolean> {
    if (!this.stopped) {
      this.stopped = true;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
    }
    const running = this.ticking;
    if (!running) {
      log.info("scheduler: detenido");
      return true;
    }
    const done = await settlesWithin(running, waitMs);
    if (done) log.info("scheduler: detenido");
    else log.warn("scheduler: se deja la ingesta en curso sin terminar (se retoma al arrancar)", { waitMs });
    return done;
  }

  status() {
    return {
      running: !this.stopped,
      ticking: this.ticking !== null,
      tickSeconds: config.scheduler.tickSeconds,
      windowMinutes: config.scheduler.windowMinutes,
      lastTick: this.lastTick,
    };
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    // Un stop()+start() rapido desde la web puede llegar aca con un timer
    // ya agendado: nunca dos a la vez (y el lock de ingesta cubre el resto).
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.ticking = this.tick().finally(() => {
        this.ticking = null;
        this.schedule(config.scheduler.tickSeconds * 1000);
      });
    }, delayMs);
  }

  private async tick(): Promise<void> {
    try {
      const result = await runDueWindows();
      this.lastTick = { at: new Date(), windows: result?.runs.length ?? 0, caughtUp: result?.caughtUp ?? null, error: null };
      if (result === null) {
        log.debug("scheduler: otra ingesta tiene el lock, se saltea el tick");
      } else if (result.runs.some((r) => r.jobsCreated > 0)) {
        this.onJobsCreated();
      }
    } catch (err) {
      this.lastTick = { at: new Date(), windows: 0, caughtUp: null, error: errorMessage(err) };
      log.error("scheduler: error en el tick", { error: errorMessage(err) });
    }

    // Las capturas vencen en horas: se revisan seguido (es un DELETE por indice).
    if (Date.now() - this.lastCapturePurgeAt > CAPTURE_PURGE_EVERY_MS) {
      this.lastCapturePurgeAt = Date.now();
      await purgeCaptures().catch((err) =>
        log.error("scheduler: error borrando capturas vencidas", { error: errorMessage(err) })
      );
    }

    if (config.scheduler.retentionDays > 0 && Date.now() - this.lastRetentionAt > RETENTION_EVERY_MS) {
      this.lastRetentionAt = Date.now();
      await purgeOldResults(config.scheduler.retentionDays).catch((err) =>
        log.error("scheduler: error purgando resultados viejos", { error: errorMessage(err) })
      );
    }
  }
}

/**
 * Borra historial viejo de verificaciones y corridas, de a pedazos para no
 * tener un DELETE largo bloqueando. sms_processing NO se purga: es la
 * identidad que evita duplicados si la API vuelve a mandar un SMS.
 */
export async function purgeOldResults(retentionDays: number): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  // La ultima corrida programada exitosa es el cursor de ventanas: nunca se borra.
  const cursor = (await lastCompletedScheduledEnd()) ?? new Date(0);
  const targets = [
    { sql: "DELETE FROM sms_link_checks WHERE checked_at < ?", params: [cutoff] },
    { sql: "DELETE FROM sync_runs WHERE started_at < ? AND window_end < ?", params: [cutoff, cursor] },
  ];
  let total = 0;
  for (const target of targets) {
    for (;;) {
      const [result] = await pool.query<import("mysql2").ResultSetHeader>(
        `${target.sql} LIMIT ${RETENTION_CHUNK}`,
        target.params
      );
      total += result.affectedRows;
      if (result.affectedRows < RETENTION_CHUNK) break;
    }
  }
  if (total > 0) log.info("scheduler: resultados viejos purgados", { deleted: total, retentionDays });
  return total;
}
