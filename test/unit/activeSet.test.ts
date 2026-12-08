import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { activeSetError, covers, shadowed } from "../../src/policies/activeSet";
import { policyInputSchema } from "../../src/policies/schema";

const pol = (name: string, rules: Record<string, unknown> = {}) => ({ name, rules: policyInputSchema.parse({ name, rules }).rules });

describe("politicas activas: combinaciones", () => {
  test("covers: vacio = todos; listas incluidas; dominios con comodin", () => {
    const all = pol("todo");
    const acme = pol("acme", { match: { clients: ["ACME"] } });
    const acmeBeta = pol("ab", { match: { clients: ["acme", "BETA"] } });
    assert.equal(covers(all.rules, acme.rules), true);
    assert.equal(covers(acme.rules, all.rules), false);
    assert.equal(covers(acmeBeta.rules, acme.rules), true);
    assert.equal(covers(acme.rules, acmeBeta.rules), false);
    // Otra dimension acota: no tapa.
    assert.equal(covers(acme.rules, pol("x", { match: { senders: ["S"] } }).rules), false);
    const star = pol("star", { match: { domains: ["*.ejemplo.com"] } });
    assert.equal(covers(star.rules, pol("a", { match: { domains: ["www.ejemplo.com", "b.ejemplo.com"] } }).rules), true);
    assert.equal(covers(star.rules, pol("b", { match: { domains: ["otro.com"] } }).rules), false);
    assert.equal(covers(pol("c", { match: { domains: ["ejemplo.com"] } }).rules, star.rules), false);
  });

  test("tapada: la que esta antes y toma todo deja sin SMS a la siguiente", () => {
    const all = pol("todo");
    const acme = pol("acme", { match: { clients: ["ACME"] } });
    assert.deepEqual(shadowed([all, acme]).map((s) => [s.policy.name, s.by.name]), [["acme", "todo"]]);
    assert.deepEqual(shadowed([acme, all]), []);
    assert.match(activeSetError([all, acme]) ?? "", /"acme" nunca recibiria SMS: "todo" esta antes/);
    assert.equal(activeSetError([acme, all]), null);
    // Dos clientes distintos conviven.
    assert.equal(activeSetError([acme, pol("beta", { match: { clients: ["BETA"] } })]), null);
  });

  test("semana de referencia no va con dia vencido ni semana anterior", () => {
    const ref = pol("ref", { match: { clients: ["R"] }, selection: { base: "semana_referencia", weekStart: "2026-11-02" } });
    const vencido = pol("v", { match: { clients: ["V"] }, selection: { base: "dia_vencido" } });
    const ayer = pol("y", { match: { clients: ["Y"] }, selection: { base: "dia_anterior" } });
    assert.match(activeSetError([ref, vencido]) ?? "", /semana de referencia/);
    assert.equal(activeSetError([ref, ayer]), null);
    // Si la de dia vencido no visita, no importa.
    assert.equal(activeSetError([ref, pol("nv", { match: { clients: ["V"] }, selection: { base: "dia_vencido", action: "no_visitar" } })]), null);
  });
});
