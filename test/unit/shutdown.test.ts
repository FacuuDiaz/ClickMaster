import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Scheduler, settlesWithin } from "../../src/service/scheduler";

describe("apagado acotado", () => {
  test("settlesWithin: true si termina a tiempo (aunque falle), false si no", async () => {
    assert.equal(await settlesWithin(Promise.resolve(1), 50), true);
    assert.equal(await settlesWithin(Promise.reject(new Error("x")), 50), true);
    assert.equal(await settlesWithin(new Promise(() => undefined), 20), false);
    assert.equal(await settlesWithin(new Promise((r) => setTimeout(r, 5)), Infinity), true);
  });

  test("Scheduler.stop no espera una ingesta larga mas alla de waitMs", async () => {
    const scheduler = new Scheduler();
    // Simula un tick en curso que no termina (una ventana de 15-20 min).
    const internals = scheduler as unknown as { stopped: boolean; ticking: Promise<void> | null };
    internals.stopped = false;
    internals.ticking = new Promise(() => undefined);
    const started = Date.now();
    assert.equal(await scheduler.stop(30), false);
    assert.ok(Date.now() - started < 1000);
    // Sin tick en curso: detenido enseguida.
    internals.ticking = null;
    assert.equal(await scheduler.stop(30), true);
  });
});
