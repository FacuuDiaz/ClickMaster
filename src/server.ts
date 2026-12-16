import { config } from "./config";
import { errorMessage, log } from "./logger";
import { assertDbConnection, pool } from "./db/pool";
import { reportsPool } from "./db/reportsPool";
import { ensureSchema } from "./db/schema";
import { createApp } from "./http/app";
import { Scheduler, settlesWithin } from "./service/scheduler";
import { processingWorker } from "./worker/processingWorker";
import { settingsStore } from "./settings/store";
import { policiesCache, seedDefaultPolicies } from "./policies/repo";
import { recordStart, recordStop } from "./db/appStartsRepo";
import { startMemoryLog } from "./service/memoryMonitor";

let shuttingDown = false;

// docker da stop_grace_period (30 s en docker-compose.yml) antes de matar el
// proceso: todo el apagado tiene que entrar ahi, o no se registra el apagado y
// cada deploy aparece como una caida.
const SHUTDOWN_DEADLINE_MS = 25_000;
// La ingesta no se espera entera (ver Scheduler.stop): solo un momento, por si
// esta por terminar.
const INGEST_WAIT_MS = 3_000;
// Visitas abiertas: hasta LINK_CHECK_TIMEOUT_MS (15 s) mas el cierre de Chromium.
const WORKER_WAIT_MS = 18_000;

async function main() {
  await assertDbConnection();
  await ensureSchema();
  await recordStart();
  startMemoryLog();
  // Lo editado desde la web pisa a .env antes de que arranque nada.
  await settingsStore.reload();
  settingsStore.startPolling();
  await seedDefaultPolicies();
  await policiesCache.refresh();
  policiesCache.startPolling();

  // Ingesta (scheduler) y verificacion (worker) arrancan solos y van
  // desacoplados: la ingesta llena la cola y el worker la drena a su ritmo.
  const scheduler = new Scheduler(() => processingWorker.wake());

  const server = createApp({ scheduler }).listen(config.port, () => {
    log.info("http: escuchando", { port: config.port });
  });

  // Prender/apagar desde la web (o desde otra instancia, al releer la base).
  settingsStore.onChange((changed) => {
    if (shuttingDown) return;
    if (changed.includes("scheduler.enabled")) {
      if (config.scheduler.enabled) scheduler.start();
      else void scheduler.stop();
    }
    if (changed.includes("worker.enabled")) {
      const toggle = config.worker.enabled ? processingWorker.start() : processingWorker.stop();
      toggle.catch((err) => log.error("worker: no se pudo prender/apagar", { error: errorMessage(err) }));
    }
  });

  if (config.scheduler.enabled) scheduler.start();
  else log.warn("scheduler: deshabilitado (SCHEDULER_ENABLED=false)");
  if (config.worker.enabled) await processingWorker.start();
  else log.warn("worker: deshabilitado (WORKER_ENABLED=false)");

  // docker stop manda SIGTERM: se devuelven a la cola los trabajos sin
  // empezar, se espera a las visitas abiertas y se registra el apagado, todo
  // dentro de stop_grace_period. La ingesta en curso se corta (se retoma al
  // arrancar).
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("app: apagando", { signal });
    // Red de seguridad: si algo se cuelga, salir antes de que docker mate el proceso.
    setTimeout(() => {
      log.warn("app: el apagado no termino a tiempo, se sale igual", { deadlineMs: SHUTDOWN_DEADLINE_MS });
      process.exit(0);
    }, SHUTDOWN_DEADLINE_MS).unref();
    server.close();
    settingsStore.stopPolling();
    policiesCache.stopPolling();
    let ingestDone = true;
    try {
      ingestDone = await scheduler.stop(INGEST_WAIT_MS);
      if (!(await settlesWithin(processingWorker.stop(), WORKER_WAIT_MS))) {
        log.warn("worker: visitas abiertas sin terminar al apagar (vuelven a la cola al vencer la reserva)");
      }
      await recordStop();
      // Con una ingesta cortada sus conexiones siguen ocupadas y pool.end()
      // esperaria: se sale directo (MySQL deshace la transaccion abierta y
      // suelta el lock de ingesta al cerrarse la conexion).
      if (ingestDone) {
        await pool.end();
        await reportsPool.end();
      }
    } catch (err) {
      log.error("app: error en el apagado", { error: errorMessage(err) });
    }
    log.info("app: apagado", { ingestCut: !ingestDone });
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  // Playwright a veces deja promesas internas rechazadas cuando se cae un
  // target: se loguean en vez de tirar abajo el proceso y todas las visitas.
  process.on("unhandledRejection", (reason) => {
    log.error("app: promesa rechazada sin manejar", { error: errorMessage(reason) });
  });
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  log.error("app: no se pudo levantar el servidor", { error: errorMessage(err) });
  process.exit(1);
});
