import fs from "fs";
import v8 from "v8";
import { log } from "../logger";

/**
 * Memoria del proceso para el Panel y los logs. El limite que importa es el
 * del heap de Node: al llegar ahi el proceso se cae ("JavaScript heap out of
 * memory") y Docker lo reinicia. Antes eso pasaba sin que se viera en ningun
 * lado.
 */

const MB = 1024 * 1024;
const LOG_EVERY_MS = 10 * 60_000;
const HIGH_PCT = 75;
const CRITICAL_PCT = 90;

export type MemoryLevel = "ok" | "alto" | "critico";

export interface MemoryStatus {
  heapUsedMb: number;
  heapLimitMb: number;
  heapPct: number;
  rssMb: number;
  // Limite del container (mem_limit), o null si no hay o no se puede leer.
  containerLimitMb: number | null;
  level: MemoryLevel;
}

function containerLimitBytes(): number | null {
  // cgroup v2 y v1. Sin limite, v2 dice "max" y v1 un numero enorme.
  for (const file of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    try {
      const n = Number(fs.readFileSync(file, "utf8").trim());
      if (Number.isFinite(n) && n > 0 && n < 2 ** 50) return n;
    } catch {
      // No existe en este sistema: se prueba el otro.
    }
  }
  return null;
}

const containerLimit = containerLimitBytes();

export function levelFor(pct: number): MemoryLevel {
  if (pct >= CRITICAL_PCT) return "critico";
  if (pct >= HIGH_PCT) return "alto";
  return "ok";
}

export function memoryStatus(): MemoryStatus {
  const usage = process.memoryUsage();
  const limit = v8.getHeapStatistics().heap_size_limit;
  const heapPct = Math.round((usage.heapUsed / limit) * 1000) / 10;
  return {
    heapUsedMb: Math.round(usage.heapUsed / MB),
    heapLimitMb: Math.round(limit / MB),
    heapPct,
    rssMb: Math.round(usage.rss / MB),
    containerLimitMb: containerLimit === null ? null : Math.round(containerLimit / MB),
    level: levelFor(heapPct),
  };
}

/** Log cada 10 minutos (warn si esta alto): permite ver si crece con los dias. */
export function startMemoryLog(): () => void {
  const timer = setInterval(() => {
    const m = memoryStatus();
    const uptimeHours = Math.round(process.uptime() / 360) / 10;
    if (m.level === "ok") log.info("memoria", { ...m, uptimeHours });
    else log.warn("memoria: uso alto del heap", { ...m, uptimeHours });
  }, LOG_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
