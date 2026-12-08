import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../../src/db/pool";
import { recordStart, recordStop, restartsSummary } from "../../src/db/appStartsRepo";
import { rows, resetTables, setupTestDb } from "../helpers/db";

before(setupTestDb);
beforeEach(resetTables);
after(() => pool.end());

const T0 = new Date("2026-12-08T10:00:00Z");
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

test("arranques: un apagado ordenado no es caida; un proceso que dejo de latir si", async () => {
  // Proceso anterior que se apago bien.
  await recordStart(min(-120));
  await recordStop(min(-100));
  // Proceso que murio sin avisar (ultimo latido a los -60).
  await pool.query(
    "INSERT INTO app_starts (started_at, last_seen_at, stopped_at, status, host) VALUES (?, ?, NULL, 'corriendo', 'x')",
    [min(-90), min(-60)]
  );

  await recordStart(T0);
  const status = (await rows("SELECT status FROM app_starts ORDER BY id")).map((r) => r.status);
  assert.deepEqual(status, ["apagado", "caido", "corriendo"]);

  const s = await restartsSummary(min(1));
  assert.equal(s.starts, 3);
  assert.equal(s.crashes, 1);
  assert.equal(s.lastCrashAt?.toISOString(), min(-60).toISOString());
  assert.equal(new Date(s.startedAt as Date).toISOString(), T0.toISOString());
  await recordStop(min(2));
});

test("arranques: fuera del periodo no cuentan", async () => {
  await recordStart(new Date(T0.getTime() - 10 * 86_400_000));
  await recordStop(new Date(T0.getTime() - 10 * 86_400_000 + 60_000));
  const s = await restartsSummary(T0);
  assert.equal(s.starts, 0);
  assert.equal(s.crashes, 0);
  assert.equal(s.lastCrashAt, null);
});
