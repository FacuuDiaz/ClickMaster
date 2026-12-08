import type { PolicyRules } from "./schema";

/**
 * Varias politicas activas a la vez (una por cliente o campana). Cada SMS va
 * a la primera que coincide por prioridad; cada una elige con su %, topes y
 * horario. Combinaciones que no se pueden guardar (el sistema las rechaza y,
 * si igual aparecen en la base, queda en espera hasta que se corrijan):
 *
 * 1. Con una semana_referencia activa la ingesta entra en modo descarte y solo
 *    guarda los elegidos. "dia_vencido" (elige al cerrar el dia sobre todos los
 *    SMS guardados) y "semana_anterior" (cuenta los SMS guardados de la semana
 *    pasada) necesitan todos los SMS en la base: con descarte elegirian sobre
 *    casi nada.
 * 2. Una activa tapada: otra activa antes en el orden toma todo lo que tomaria
 *    ella, asi que nunca recibe un SMS (activarla no haria nada).
 */

export class ActivePolicyConflictError extends Error {}

const NEEDS_ALL_SMS: Record<string, string> = {
  dia_vencido: "dia vencido",
  semana_anterior: "semana anterior",
};

interface ActiveLike {
  name: string;
  rules: PolicyRules;
}

const TEXT_KEYS = ["clients", "senders", "countries", "networks", "mccmnc", "vendors"] as const;

const norm = (v: string) => v.trim().toLowerCase();
const normDomain = (v: string) => norm(v).replace(/^www\./, "");

/** El patron de dominio `outer` incluye todo lo que incluye `inner`. */
function domainCovers(outer: string, inner: string): boolean {
  const o = normDomain(outer);
  const i = normDomain(inner);
  if (o === i) return true;
  if (!o.startsWith("*.")) return false;
  const base = o.slice(2);
  const innerBase = i.startsWith("*.") ? i.slice(2) : i;
  return innerBase === base || innerBase.endsWith(`.${base}`);
}

/**
 * `first` toma todos los SMS que tomaria `second` (cada lista de `first`
 * esta vacia = todos, o incluye todos los valores de la de `second`).
 * Conservador: solo dice que si cuando es seguro.
 */
export function covers(first: PolicyRules, second: PolicyRules): boolean {
  const a = first.match;
  const b = second.match;
  const textOk = TEXT_KEYS.every((k) => {
    if (a[k].length === 0) return true;
    const theirs = new Set(a[k].map(norm));
    return b[k].length > 0 && b[k].every((v) => theirs.has(norm(v)));
  });
  if (!textOk) return false;
  if (a.domains.length === 0) return true;
  return b.domains.length > 0 && b.domains.every((d) => a.domains.some((o) => domainCovers(o, d)));
}

/** Activas que nunca reciben SMS, con la que las tapa. `active` por prioridad. */
export function shadowed<T extends ActiveLike>(active: T[]): { policy: T; by: T }[] {
  const out: { policy: T; by: T }[] = [];
  active.forEach((p, i) => {
    const by = active.slice(0, i).find((q) => covers(q.rules, p.rules));
    if (by) out.push({ policy: p, by });
  });
  return out;
}

/** Mensaje si el conjunto de activas (por prioridad) no se puede usar, o null. */
export function activeSetError(active: ActiveLike[]): string | null {
  const visiting = active.filter((p) => p.rules.selection.action === "visitar");
  const discard = visiting.find((p) => p.rules.selection.base === "semana_referencia");
  const bad = discard ? visiting.filter((p) => NEEDS_ALL_SMS[p.rules.selection.base]) : [];
  if (discard && bad.length > 0) {
    const names = bad.map((p) => `"${p.name}" (base ${NEEDS_ALL_SMS[p.rules.selection.base]})`).join(", ");
    return (
      `${names} no puede estar activa junto con "${discard.name}" (semana de referencia): ` +
      "con semana de referencia solo se guardan los SMS elegidos, y esa base necesita todos los SMS guardados"
    );
  }
  const [hidden] = shadowed(active);
  if (hidden) {
    return (
      `"${hidden.policy.name}" nunca recibiria SMS: "${hidden.by.name}" esta antes en el orden y toma todos los que tomaria. ` +
      `Pone "${hidden.policy.name}" antes en el orden o acota la coincidencia de "${hidden.by.name}"`
    );
  }
  return null;
}

export function assertActiveSet(active: ActiveLike[]): void {
  const error = activeSetError(active);
  if (error) throw new ActivePolicyConflictError(error);
}
