import { test } from "node:test";
import assert from "node:assert/strict";
import { SharedBrowser, type BrowserLike } from "../../src/checker/sharedBrowser";
import { levelFor } from "../../src/service/memoryMonitor";

class FakeBrowser implements BrowserLike {
  closed = false;
  constructor(readonly n: number) {}
  isConnected() {
    return !this.closed;
  }
  async close() {
    this.closed = true;
  }
  on() {
    return this;
  }
}

function setup(maxUses: number) {
  const launched: FakeBrowser[] = [];
  const shared = new SharedBrowser(async () => {
    const b = new FakeBrowser(launched.length + 1);
    launched.push(b);
    return b;
  }, () => maxUses);
  return { shared, launched };
}

test("chromium compartido: se recicla cada N visitas y el viejo se cierra", async () => {
  const { shared, launched } = setup(3);
  const used: number[] = [];
  for (let i = 0; i < 7; i++) await shared.use(async (b) => used.push(b.n));
  assert.deepEqual(used, [1, 1, 1, 2, 2, 2, 3]);
  assert.equal(shared.recycled, 2);
  assert.deepEqual(launched.map((b) => b.closed), [true, true, false]);
});

test("chromium compartido: al reciclar no corta las visitas abiertas del viejo", async () => {
  const { shared, launched } = setup(2);
  let release!: () => void;
  const slow = shared.use((b) => new Promise<number>((resolve) => (release = () => resolve(b.n))));
  await shared.use(async (b) => b.n);
  // Tercera visita: toca reciclar, pero la primera sigue abierta en el viejo.
  const third = await shared.use(async (b) => b.n);
  assert.equal(third, 2);
  assert.equal(launched[0].closed, false);
  release();
  assert.equal(await slow, 1);
  assert.equal(launched[0].closed, true);
  assert.equal(launched[1].closed, false);
});

test("chromium compartido: con 0 no se recicla nunca; visitas a la vez lanzan uno solo", async () => {
  const { shared, launched } = setup(0);
  await Promise.all(Array.from({ length: 50 }, () => shared.use(async (b) => b.n)));
  assert.equal(launched.length, 1);
  assert.equal(shared.recycled, 0);
  await shared.close();
  assert.equal(shared.isOpen, false);
  assert.equal(launched[0].closed, true);
});

test("memoria: nivel por % del heap", () => {
  assert.equal(levelFor(40), "ok");
  assert.equal(levelFor(75), "alto");
  assert.equal(levelFor(92.5), "critico");
});
