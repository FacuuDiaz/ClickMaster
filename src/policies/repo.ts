import type { ResultSetHeader, RowDataPacket } from "mysql2";
import { pool, withTransaction, type DbConnection } from "../db/pool";
import { insertAudit, parseJsonColumn, type Actor } from "../db/auditRepo";
import { errorMessage, log } from "../logger";
import { config } from "../config";
import { periodStarts } from "./schedule";
import { policyInputSchema, rulesSchema, type Policy, type PolicyInput } from "./schema";
import { activeSetError, assertActiveSet } from "./activeSet";

function mapPolicy(r: RowDataPacket): Policy | null {
  const rules = rulesSchema.safeParse(parseJsonColumn(r.rules));
  if (!rules.success) {
    // No deberia pasar (se valida al guardar); si pasa, la politica no se aplica.
    log.error("politicas: reglas invalidas en la base, se ignora", { policyId: Number(r.id) });
    return null;
  }
  return {
    id: Number(r.id),
    name: r.name,
    enabled: Boolean(r.enabled),
    priority: Number(r.priority),
    rules: rules.data,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
  };
}

export async function listPolicies(conn: DbConnection | typeof pool = pool): Promise<Policy[]> {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT id, name, enabled, priority, rules, created_at, updated_at, updated_by FROM policies ORDER BY priority, id"
  );
  return rows.map(mapPolicy).filter((p): p is Policy => p !== null);
}

export class PolicyNotFoundError extends Error {}

async function lockedPolicy(conn: DbConnection, id: number): Promise<Policy> {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT id, name, enabled, priority, rules, created_at, updated_at, updated_by FROM policies WHERE id = ? FOR UPDATE",
    [id]
  );
  const policy = rows.length ? mapPolicy(rows[0]) : null;
  if (!policy) throw new PolicyNotFoundError(`No existe la politica ${id}`);
  return policy;
}

const snapshot = (p: { name: string; enabled: boolean; rules: unknown; priority?: number }) => ({
  name: p.name,
  enabled: p.enabled,
  rules: p.rules,
});

// ---------- Varias activas y cambios en tiempo de ejecucion ----------

/**
 * Que hacer si, al retomar el contenido del dia, la politica nueva vuelve a
 * elegir un SMS que ya se clickeo: "igual" = el click hecho cuenta (no se
 * visita de nuevo); "doble" = se visita otra vez (sms_processing.clicks = 2).
 */
export const REPEAT_MODES = ["igual", "doble"] as const;
export type RepeatMode = (typeof REPEAT_MODES)[number];

const sameRules = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Activas, bloqueadas (por prioridad). */
async function activeLocked(conn: DbConnection): Promise<Policy[]> {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT id, name, enabled, priority, rules, created_at, updated_at, updated_by FROM policies WHERE enabled = 1 ORDER BY priority, id FOR UPDATE"
  );
  return rows.map(mapPolicy).filter((p): p is Policy => p !== null);
}

/**
 * Valida el conjunto de activas que quedaria: `without` sale, `with` entra
 * (o reemplaza a la de su mismo id). Tira ActivePolicyConflictError.
 */
/**
 * Valida las activas como quedarian con `with` prendida (en su lugar del
 * orden: `priority`, Infinity = al final) o con el orden `order` (ids).
 */
async function checkActiveSet(
  conn: DbConnection,
  change: { with?: { id: number; name: string; rules: Policy["rules"]; priority: number }; order?: number[] }
): Promise<void> {
  const current = await activeLocked(conn);
  const next: { id: number; name: string; rules: Policy["rules"]; priority: number }[] = current.filter((p) => p.id !== change.with?.id);
  if (change.with) next.push(change.with);
  const rank = change.order ? new Map(change.order.map((id, i) => [id, i])) : null;
  next.sort((a, b) => (rank ? (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0) : a.priority - b.priority || a.id - b.id));
  assertActiveSet(next);
}

/** Apaga todas menos `keepId` (auditado). */
async function deactivateOthers(conn: DbConnection, keepId: number | null, actor: Actor, now: Date): Promise<void> {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT id, name FROM policies WHERE enabled = 1 AND id <> ? FOR UPDATE",
    [keepId ?? 0]
  );
  if (rows.length === 0) return;
  await conn.query("UPDATE policies SET enabled = 0, updated_at = ?, updated_by = ? WHERE id IN (?)", [now, actor.name, rows.map((r) => r.id)]);
  await insertAudit(
    rows.map((r) => ({ entity: "policy" as const, action: "deactivate", ref: `${r.id}: ${r.name}`, oldValue: { enabled: true }, newValue: { enabled: false } })),
    actor,
    now,
    conn
  );
}

/**
 * Registra un cambio en las activas: se aplica (retake.ts) sobre el contenido
 * del dia en curso, desde las 00:00 en hora de Alaris. from = como estaba la
 * politica (null si se activa), to = como queda (null si se apaga o borra).
 * Un cambio pendiente anterior queda reemplazado y sus politicas pasan a
 * `affected` del nuevo: el retome re-elige el dia de todas de una vez.
 * `also` = otras politicas que toca este cambio (las que apaga setActivePolicy).
 */
async function recordChange(
  conn: DbConnection,
  from: { id: number; name: string } | null,
  to: { id: number; name: string } | null,
  repeat: RepeatMode,
  actor: Actor,
  now: Date,
  also: number[] = []
): Promise<number> {
  const [pending] = await conn.query<RowDataPacket[]>(
    "SELECT from_policy_id, to_policy_id, affected FROM policy_changes WHERE status = 'pendiente' FOR UPDATE"
  );
  const affected = new Set<number>(also);
  for (const c of pending) {
    if (c.from_policy_id !== null) affected.add(Number(c.from_policy_id));
    if (c.to_policy_id !== null) affected.add(Number(c.to_policy_id));
    const extra = parseJsonColumn(c.affected);
    if (Array.isArray(extra)) for (const id of extra) affected.add(Number(id));
  }
  await conn.query("UPDATE policy_changes SET status = 'reemplazado' WHERE status = 'pendiente'");
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO policy_changes
       (created_at, actor, from_policy_id, to_policy_id, from_name, to_name, repeat_mode, period_start, status, affected)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pendiente', ?)`,
    [now, actor.name, from?.id ?? null, to?.id ?? null, from?.name ?? null, to?.name ?? null, repeat,
      periodStarts(now, config.edr.timezoneOffsetMinutes).day, affected.size ? JSON.stringify([...affected]) : null]
  );
  await insertAudit(
    [{ entity: "policy", action: "change", ref: `${from?.name ?? "por defecto"} -> ${to?.name ?? "por defecto"}`, newValue: { repeat } }],
    actor,
    now,
    conn
  );
  return result.insertId;
}

export interface SaveResult {
  id: number;
  // Cambio registrado (hay que aplicarlo) o null si no cambio nada en ejecucion.
  changeId: number | null;
}

/** Las nuevas van al final (menor prioridad). Creada activa, se suma a las activas. */
export async function createPolicy(input: PolicyInput, actor: Actor, now = new Date(), repeat: RepeatMode = "igual"): Promise<SaveResult> {
  const out = await withTransaction(async (conn) => {
    if (input.enabled) await checkActiveSet(conn, { with: { id: 0, name: input.name, rules: input.rules, priority: Infinity } });
    const [max] = await conn.query<RowDataPacket[]>("SELECT COALESCE(MAX(priority), 0) AS p FROM policies FOR UPDATE");
    const [result] = await conn.query<ResultSetHeader>(
      `INSERT INTO policies (name, enabled, priority, rules, created_at, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [input.name, input.enabled, Number(max[0].p) + 1, JSON.stringify(input.rules), now, now, actor.name]
    );
    const id = result.insertId;
    await insertAudit(
      [{ entity: "policy", action: "create", ref: `${id}: ${input.name}`, newValue: snapshot(input) }],
      actor,
      now,
      conn
    );
    let changeId: number | null = null;
    if (input.enabled) changeId = await recordChange(conn, null, { id, name: input.name }, repeat, actor, now);
    return { id, changeId };
  });
  await policiesCache.refresh();
  return out;
}

/**
 * Editar. Es un cambio en ejecucion si se activa, se desactiva o se cambian
 * las reglas de una activa.
 */
export async function updatePolicy(id: number, input: PolicyInput, actor: Actor, now = new Date(), repeat: RepeatMode = "igual"): Promise<SaveResult> {
  const out = await withTransaction(async (conn) => {
    const old = await lockedPolicy(conn, id);
    if (input.enabled) await checkActiveSet(conn, { with: { id, name: input.name, rules: input.rules, priority: old.priority } });
    await conn.query(
      "UPDATE policies SET name = ?, enabled = ?, rules = ?, updated_at = ?, updated_by = ? WHERE id = ?",
      [input.name, input.enabled, JSON.stringify(input.rules), now, actor.name, id]
    );
    await insertAudit(
      [{ entity: "policy", action: "update", ref: `${id}: ${input.name}`, oldValue: snapshot(old), newValue: snapshot(input) }],
      actor,
      now,
      conn
    );
    let changeId: number | null = null;
    if (input.enabled) {
      if (!old.enabled || !sameRules(old.rules, input.rules)) {
        changeId = await recordChange(conn, old.enabled ? old : null, { id, name: input.name }, repeat, actor, now);
      }
    } else if (old.enabled) {
      changeId = await recordChange(conn, old, null, repeat, actor, now);
    }
    return { id, changeId };
  });
  await policiesCache.refresh();
  return out;
}

/** Prende o apaga una politica, sin tocar las demas activas. */
export async function setPolicyEnabled(id: number, enabled: boolean, actor: Actor, now = new Date(), repeat: RepeatMode = "igual"): Promise<SaveResult> {
  const out = await withTransaction(async (conn) => {
    const target = await lockedPolicy(conn, id);
    if (target.enabled === enabled) return { id, changeId: null };
    if (enabled) await checkActiveSet(conn, { with: target });
    await conn.query("UPDATE policies SET enabled = ?, updated_at = ?, updated_by = ? WHERE id = ?", [enabled, now, actor.name, id]);
    await insertAudit(
      [{ entity: "policy", action: enabled ? "activate" : "deactivate", ref: `${id}: ${target.name}`, oldValue: { enabled: !enabled }, newValue: { enabled } }],
      actor,
      now,
      conn
    );
    const changeId = enabled
      ? await recordChange(conn, null, target, repeat, actor, now)
      : await recordChange(conn, target, null, repeat, actor, now);
    return { id, changeId };
  });
  await policiesCache.refresh();
  return out;
}

/**
 * Deja activa solo `id` (o ninguna: en espera). Atajo de la API anterior; la
 * web prende y apaga de a una (setPolicyEnabled).
 */
export async function setActivePolicy(id: number | null, actor: Actor, now = new Date(), repeat: RepeatMode = "igual"): Promise<SaveResult> {
  const out = await withTransaction(async (conn) => {
    const active = await activeLocked(conn);
    const previous = active[0] ?? null;
    const target = id === null ? null : await lockedPolicy(conn, id);
    if (active.length === (target ? 1 : 0) && (previous?.id ?? null) === (target?.id ?? null)) return { id: id ?? 0, changeId: null };
    await deactivateOthers(conn, target?.id ?? null, actor, now);
    if (target && !target.enabled) {
      await conn.query("UPDATE policies SET enabled = 1, updated_at = ?, updated_by = ? WHERE id = ?", [now, actor.name, target.id]);
      await insertAudit(
        [{ entity: "policy", action: "activate", ref: `${target.id}: ${target.name}`, oldValue: { enabled: false }, newValue: { enabled: true } }],
        actor,
        now,
        conn
      );
    }
    // Las que se apagaron y la que queda: el retome re-elige el dia de todas.
    const changeId = await recordChange(conn, previous?.id === target?.id ? null : previous, target, repeat, actor, now, active.map((p) => p.id));
    return { id: id ?? 0, changeId };
  });
  await policiesCache.refresh();
  return out;
}

/**
 * Los SMS que ya tenian esta politica conservan el policy_id (historial):
 * el dashboard los muestra como "politica borrada". Borrar la activa es un
 * cambio en ejecucion (pasa a la regla por defecto).
 */
export async function deletePolicy(id: number, actor: Actor, now = new Date(), repeat: RepeatMode = "igual"): Promise<SaveResult> {
  const out = await withTransaction(async (conn) => {
    const old = await lockedPolicy(conn, id);
    await conn.query("DELETE FROM policies WHERE id = ?", [id]);
    await insertAudit([{ entity: "policy", action: "delete", ref: `${id}: ${old.name}`, oldValue: snapshot(old) }], actor, now, conn);
    const changeId = old.enabled ? await recordChange(conn, old, null, repeat, actor, now) : null;
    return { id, changeId };
  });
  await policiesCache.refresh();
  return out;
}

export interface PolicyChange {
  id: number;
  createdAt: Date;
  actor: string | null;
  fromPolicyId: number | null;
  toPolicyId: number | null;
  fromName: string | null;
  toName: string | null;
  repeatMode: RepeatMode;
  periodStart: Date;
  status: "pendiente" | "aplicando" | "aplicado" | "reemplazado" | "error";
  appliedAt: Date | null;
  result: unknown;
  error: string | null;
  // Otras politicas que toca (cambios reemplazados, orden de las activas).
  affected: number[];
}

export async function listChanges(limit = 10): Promise<PolicyChange[]> {
  const [rows] = await pool.query<RowDataPacket[]>("SELECT * FROM policy_changes ORDER BY id DESC LIMIT ?", [limit]);
  return rows.map((r) => ({
    id: Number(r.id),
    createdAt: r.created_at,
    actor: r.actor,
    fromPolicyId: r.from_policy_id === null ? null : Number(r.from_policy_id),
    toPolicyId: r.to_policy_id === null ? null : Number(r.to_policy_id),
    fromName: r.from_name,
    toName: r.to_name,
    repeatMode: r.repeat_mode,
    periodStart: r.period_start,
    status: r.status,
    appliedAt: r.applied_at,
    result: parseJsonColumn(r.result),
    error: r.error,
    affected: (parseJsonColumn(r.affected) as number[] | null) ?? [],
  }));
}

/** Modo de repetidos del ultimo cambio aplicado a la politica que cubre `at`. */
export async function repeatModeFor(policyId: number | null, at: Date): Promise<RepeatMode> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT repeat_mode FROM policy_changes
      WHERE to_policy_id <=> ? AND period_start <= ? AND status IN ('aplicando', 'aplicado')
      ORDER BY id DESC LIMIT 1`,
    [policyId, at]
  );
  return rows.length ? rows[0].repeat_mode : "igual";
}

/**
 * `ids` en el orden nuevo (primero = mayor prioridad). Tienen que estar todas.
 * Si cambia el orden entre las activas es un cambio en ejecucion: un SMS que
 * toman dos activas pasa a la que quedo primero (se re-asigna el dia).
 */
export async function reorderPolicies(ids: number[], actor: Actor, now = new Date()): Promise<SaveResult> {
  const out = await withTransaction(async (conn) => {
    const current = await listPolicies(conn);
    const known = new Set(current.map((p) => p.id));
    if (ids.length !== known.size || !ids.every((id) => known.has(id)) || new Set(ids).size !== ids.length) {
      throw new PolicyNotFoundError("El orden tiene que incluir todas las politicas una sola vez");
    }
    await checkActiveSet(conn, { order: ids });
    for (const [i, id] of ids.entries()) {
      await conn.query("UPDATE policies SET priority = ? WHERE id = ?", [i + 1, id]);
    }
    await insertAudit(
      [{ entity: "policy", action: "reorder", oldValue: current.map((p) => p.id), newValue: ids }],
      actor,
      now,
      conn
    );
    const activeBefore = current.filter((p) => p.enabled).map((p) => p.id);
    const enabled = new Set(activeBefore);
    const activeAfter = ids.filter((id) => enabled.has(id));
    const changeId =
      activeBefore.join(",") !== activeAfter.join(",") ? await recordChange(conn, null, null, "igual", actor, now, activeBefore) : null;
    return { id: 0, changeId };
  });
  await policiesCache.refresh();
  return out;
}

// ---------- Politicas de fabrica ----------

/**
 * Las 3 que trae la lista la primera vez. Las tres toman todos los SMS, asi
 * que solo manda la primera activa: la 2 y la 3 arrancan apagadas como
 * alternativas listas para usar.
 */
export const DEFAULT_POLICIES: PolicyInput[] = [
  {
    name: "20% de cada ventana",
    enabled: true,
    rules: { selection: { percentage: 20, base: "ventana", strategy: "intercalado" } },
  },
  {
    name: "20% del dia vencido",
    enabled: false,
    rules: { selection: { percentage: 20, base: "dia_vencido", strategy: "intercalado" } },
  },
  {
    name: "20% del mismo dia de la semana anterior",
    enabled: false,
    rules: { selection: { percentage: 20, base: "semana_anterior", weeks: 1, strategy: "intercalado" } },
  },
].map((p) => policyInputSchema.parse(p));

/**
 * Carga las politicas de fabrica si nunca se crearon politicas: tabla vacia
 * y sin historial de politicas (si alguien las borro todas a proposito, no
 * vuelven). Devuelve cuantas creo.
 */
export async function seedDefaultPolicies(now = new Date()): Promise<number> {
  const created = await withTransaction(async (conn) => {
    const [[policies], [audit]] = await Promise.all([
      conn.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM policies FOR UPDATE"),
      conn.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM config_audit WHERE entity = 'policy'"),
    ]);
    if (Number(policies[0].n) > 0 || Number(audit[0].n) > 0) return 0;
    const actor: Actor = { name: "sistema", ip: null };
    for (const [i, input] of DEFAULT_POLICIES.entries()) {
      const [result] = await conn.query<ResultSetHeader>(
        `INSERT INTO policies (name, enabled, priority, rules, created_at, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [input.name, input.enabled, i + 1, JSON.stringify(input.rules), now, now, actor.name]
      );
      await insertAudit(
        [{ entity: "policy", action: "create", ref: `${result.insertId}: ${input.name}`, newValue: snapshot(input) }],
        actor,
        now,
        conn
      );
    }
    return DEFAULT_POLICIES.length;
  });
  if (created > 0) log.info("politicas: se cargaron las politicas de fabrica", { created });
  return created;
}

// ---------- Conteos para historico y topes ----------

/** SMS con link asignados a la politica, por edr_date (incluye los no muestreados). */
export async function countPolicySms(
  policyId: number,
  start: Date,
  end: Date,
  db: { query: typeof pool.query } = pool
): Promise<number> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM sms_processing FORCE INDEX (idx_policy_edr)
      WHERE policy_id = ? AND edr_date >= ? AND edr_date < ?`,
    [policyId, start, end]
  );
  return Number(rows[0].n);
}

/**
 * Elegidos para visitar por la politica desde `since` (por momento de
 * seleccion, no de ingesta). Para los topes por hora y por dia.
 */
export async function countApprovedSince(conn: DbConnection, policyId: number, since: Date): Promise<number> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM sms_processing FORCE INDEX (idx_policy_selected)
      WHERE policy_id = ? AND selected_at >= ? AND status <> 'skipped'`,
    [policyId, since]
  );
  return Number(rows[0].n);
}

// ---------- Cache en memoria ----------

const RELOAD_EVERY_MS = 30_000;

/**
 * Politicas en memoria para la ingesta y el worker. Se recargan al
 * guardar, al empezar cada ventana de ingesta y cada 30 s (otras instancias).
 */
class PoliciesCache {
  private all: Policy[] = [];
  private byIdMap = new Map<number, Policy>();
  private timer: NodeJS.Timeout | null = null;

  async refresh(): Promise<Policy[]> {
    this.all = await listPolicies();
    this.byIdMap = new Map(this.all.map((p) => [p.id, p]));
    return this.all;
  }

  /** Activas, por prioridad. */
  active(): Policy[] {
    return this.all.filter((p) => p.enabled);
  }

  /**
   * Por que las activas no se pueden usar (combinacion invalida, una tapada),
   * o null. La web no deja guardarlas asi; si igual aparecen (editadas a mano
   * en la base) todo queda en espera, igual que sin ninguna activa.
   */
  problem(): string | null {
    return activeSetError(this.active());
  }

  /** Hay activas y se pueden usar: la ingesta y el worker corren. */
  ready(): boolean {
    return this.active().length > 0 && this.problem() === null;
  }

  list(): Policy[] {
    return this.all;
  }

  byId(id: number | null): Policy | null {
    return id === null ? null : this.byIdMap.get(id) ?? null;
  }

  startPolling(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.refresh().catch((err) => log.error("politicas: no se pudieron releer", { error: errorMessage(err) }));
    }, RELOAD_EVERY_MS);
    this.timer.unref();
  }

  stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const policiesCache = new PoliciesCache();
