import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import express from 'express';

test('sync status follows the task for scheduled and manual runs', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'org-radar-sync-test-'));
  const envBefore = { ...process.env };
  process.env.ORG_RADAR_DATA_DIR = directory;
  process.env.ORG_RADAR_DB_PATH = path.join(directory, 'test.sqlite');
  process.env.ORG_RADAR_TEST_DWS_DIR = directory;
  process.env.ORG_RADAR_DWS_USER_BATCH_DELAY_MS = '0';
  process.env.PATH = `${directory}${path.delimiter}${process.env.PATH}`;
  copyFileSync(new URL('./fixtures/dws.cjs', import.meta.url), path.join(directory, 'dws'));
  chmodSync(path.join(directory, 'dws'), 0o755);

  const { initDb, closeDb } = await import('../src/db/connection.js');
  const { runSync, isSyncRunning, getActiveSyncStatus, markInterruptedSyncRuns, SyncAlreadyRunningError } = await import('../src/services/syncService.js');
  const { default: syncRoutes } = await import('../src/routes/sync.js');
  const db = initDb();
  const app = express();
  app.use('/api', syncRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api`;

  const allow = (operation: string) => writeFileSync(path.join(directory, `${operation}.allow`), '');
  const allowAll = () => ['list-children', 'list-members', 'get'].forEach(allow);
  const reset = () => {
    for (const file of ['list-children.allow', 'list-members.allow', 'get.allow', 'fail']) {
      rmSync(path.join(directory, file), { force: true });
    }
  };
  const readStatus = async () => {
    const response = await fetch(`${base}/sync/status`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const waitFor = async (condition: () => boolean) => {
    const deadline = Date.now() + 10000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for sync progress');
      await delay(20);
    }
  };

  t.after(async () => {
    allowAll();
    await waitFor(() => !isSyncRunning());
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
    process.env = envBefore;
    rmSync(directory, { recursive: true, force: true });
  });

  await t.test('opening the page only reads status and does not start a task', async () => {
    assert.equal((await readStatus()).status, 'idle');
    assert.equal((await readStatus()).status, 'idle');
    assert.equal(isSyncRunning(), false);
    assert.deepEqual(db.prepare('SELECT COUNT(*) AS count FROM sync_runs').get(), { count: 0 });
  });

  await t.test('automatic progress is visible and a concurrent manual request cannot leave a stale 0/5 state', async () => {
    reset();
    // The scheduler calls runSync without a progress callback.
    const task = runSync();
    const first = await readStatus();
    assert.equal(first.status, 'running');
    assert.equal(first.stageIndex, 1);
    assert.ok(first.syncRunId);
    assert.ok(first.startedAt);
    await assert.rejects(runSync(), SyncAlreadyRunningError);

    const concurrent = await fetch(`${base}/sync`, { method: 'POST' });
    assert.equal(concurrent.status, 200);
    assert.equal((await concurrent.json()).syncRunId, first.syncRunId);
    assert.deepEqual(db.prepare('SELECT COUNT(*) AS count FROM sync_runs').get(), { count: 1 });

    allow('list-children');
    await waitFor(() => getActiveSyncStatus()?.stageIndex === 2);
    assert.equal((await readStatus()).stageIndex, 2);
    allow('list-members');
    await waitFor(() => getActiveSyncStatus()?.stageIndex === 3);
    assert.equal((await readStatus()).stageIndex, 3);
    allow('get');
    await task;

    assert.equal(isSyncRunning(), false);
    assert.equal(getActiveSyncStatus(), null);
    const finished = await readStatus();
    assert.equal(finished.status, 'success');
    assert.equal(finished.stageIndex, 5);
    assert.equal(finished.syncRunId, first.syncRunId);
    assert.equal((await readStatus()).status, 'success');

    const manual = await fetch(`${base}/sync`, { method: 'POST' });
    assert.equal(manual.status, 202);
    assert.notEqual((await manual.json()).syncRunId, first.syncRunId);
    await waitFor(() => !isSyncRunning());
    assert.equal((await readStatus()).status, 'success');
  });

  await t.test('a failed automatic run clears running state and a manual retry can finish', async () => {
    writeFileSync(path.join(directory, 'fail'), '');
    await assert.rejects(runSync(), /批量获取人员详情失败/);
    assert.equal(isSyncRunning(), false);
    assert.equal(getActiveSyncStatus(), null);
    const failed = await readStatus();
    assert.equal(failed.status, 'failed');
    assert.ok(failed.finishedAt);
    assert.match(failed.errorMessage, /批量获取人员详情失败/);
    assert.equal((await readStatus()).status, 'failed');

    rmSync(path.join(directory, 'fail'));
    assert.equal((await fetch(`${base}/sync`, { method: 'POST' })).status, 202);
    await waitFor(() => !isSyncRunning());
    assert.equal((await readStatus()).status, 'success');
  });

  await t.test('failure to create a sync log releases the lock', async () => {
    db.exec(`CREATE TRIGGER reject_sync_insert BEFORE INSERT ON sync_runs
      BEGIN SELECT RAISE(ABORT, 'test log insert failure'); END;`);
    await assert.rejects(runSync(), /test log insert failure/);
    assert.equal(isSyncRunning(), false);
    assert.equal(getActiveSyncStatus(), null);
    db.exec('DROP TRIGGER reject_sync_insert');
    await runSync();
    assert.equal((await readStatus()).status, 'success');
  });

  await t.test('a task interrupted by restart is reported as failed', async () => {
    db.prepare("INSERT INTO sync_runs (id, started_at, status) VALUES (?, ?, 'running')")
      .run('interrupted-test-run', new Date(Date.now() + 1000).toISOString());
    markInterruptedSyncRuns();
    const interrupted = await readStatus();
    assert.equal(interrupted.status, 'failed');
    assert.match(interrupted.errorMessage, /服务重启/);
    assert.equal(isSyncRunning(), false);
  });
});
