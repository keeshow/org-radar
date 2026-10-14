import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('population trends start after the retained baseline snapshot', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'org-radar-trend-test-'));
  const envBefore = { ...process.env };
  process.env.ORG_RADAR_DATA_DIR = directory;
  process.env.ORG_RADAR_DB_PATH = path.join(directory, 'test.sqlite');
  const { initDb, closeDb } = await import('../src/db/connection.js');
  const { getOrganizationHealth, getDepartmentHealth } = await import('../src/services/analyticsService.js');
  const db = initDb();
  t.after(() => {
    closeDb();
    process.env = envBefore;
    rmSync(directory, { recursive: true, force: true });
  });

  const baselineTime = '2026-10-08T00:00:00.000Z';
  const latestTime = '2026-10-09T02:00:00.000Z';
  const departments = (ids: string[]) => ids.map((id) => ({ deptId: id, deptName: id, deptPath: id }));

  function seed(baseline: Record<string, string[]>, current: Record<string, string[]>) {
    db.exec('DELETE FROM change_events; DELETE FROM snapshot_persons; DELETE FROM snapshots; DELETE FROM person_departments; DELETE FROM persons; DELETE FROM departments;');
    for (const id of ['a', 'b']) {
      db.prepare('INSERT INTO departments (dept_id, dept_name, dept_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, id, id, baselineTime, latestTime);
    }
    for (const [index, members] of [baseline, current].entries()) {
      const time = index === 0 ? baselineTime : latestTime;
      const snapshotId = `snapshot-${index}`;
      db.prepare('INSERT INTO snapshots (id, synced_at, total_person_count, total_department_count, created_at) VALUES (?, ?, ?, 2, ?)')
        .run(snapshotId, time, Object.keys(members).length, time);
      for (const [userId, deptIds] of Object.entries(members)) {
        db.prepare('INSERT INTO snapshot_persons (snapshot_id, user_id, name, departments_json, profile_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(snapshotId, userId, userId, JSON.stringify(departments(deptIds)), userId, time);
      }
    }
    for (const [userId, deptIds] of Object.entries(current)) {
      db.prepare(`INSERT INTO persons (user_id, name, first_seen_at, last_seen_at, last_sync_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(userId, userId, baselineTime, latestTime, latestTime, baselineTime, latestTime);
      for (const deptId of deptIds) {
        db.prepare('INSERT INTO person_departments (user_id, dept_id, dept_name, dept_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(userId, deptId, deptId, deptId, baselineTime, latestTime);
      }
    }
  }

  function event(id: string, type: string, time: string, from: string[], to: string[]) {
    db.prepare(`INSERT INTO change_events (id, type, user_id, person_name, occurred_at, detected_at,
      from_departments_json, to_departments_json, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, type, id, id, time, time, JSON.stringify(departments(from)), JSON.stringify(departments(to)), type, time);
  }

  await t.test('a baseline departure is not subtracted twice or followed by an artificial rise', () => {
    seed({ u1: ['a'], u2: ['a'], u3: ['a'] }, { u1: ['a'], u2: ['a'] });
    event('baseline-departure', 'person_removed', baselineTime, ['a'], []);
    event('u3', 'person_removed', latestTime, ['a'], []);
    assert.deepEqual(getOrganizationHealth().trend.map(({ syncedAt, totalPersons }) => [syncedAt, totalPersons]), [
      [baselineTime, 3], [latestTime, 2],
    ]);
    assert.deepEqual(getDepartmentHealth('a')?.trend.map(({ syncedAt, memberCount }) => [syncedAt, memberCount]), [
      [baselineTime, 3], [latestTime, 2],
    ]);
  });

  await t.test('a baseline arrival is not added twice or followed by an artificial fall', () => {
    seed({ u1: ['a'], u2: ['a'], u3: ['a'] }, { u1: ['a'], u2: ['a'], u3: ['a'], u4: ['a'] });
    event('u3', 'person_added', baselineTime, [], ['a']);
    event('u4', 'person_added', latestTime, [], ['a']);
    assert.deepEqual(getOrganizationHealth().trend.map((point) => point.totalPersons), [3, 4]);
    assert.deepEqual(getDepartmentHealth('a')?.trend.map((point) => point.memberCount), [3, 4]);
  });

  await t.test('department transfers already included in the baseline are not replayed', () => {
    seed({ u1: ['a'], u2: ['a'], u3: ['a'], u4: ['b'] }, { u1: ['a'], u2: ['a'], u3: ['b'], u4: ['b'] });
    event('baseline-transfer', 'department_changed', baselineTime, ['b'], ['a']);
    event('later-transfer', 'department_changed', latestTime, ['a'], ['b']);
    assert.deepEqual(getDepartmentHealth('a')?.trend.map((point) => point.memberCount), [3, 2]);
    assert.deepEqual(getDepartmentHealth('b')?.trend.map((point) => point.memberCount), [1, 2]);
    assert.deepEqual(getOrganizationHealth().trend.map((point) => point.totalPersons), [4, 4]);
  });

  await t.test('no changes after the baseline do not create a correction at the current time', () => {
    seed({ u1: ['a'], u2: ['a'] }, { u1: ['a'], u2: ['a'] });
    event('baseline-departure', 'person_removed', baselineTime, ['a'], []);
    assert.deepEqual(getOrganizationHealth().trend.map(({ syncedAt, totalPersons }) => [syncedAt, totalPersons]), [
      [baselineTime, 2], [latestTime, 2],
    ]);
    assert.deepEqual(getDepartmentHealth('a')?.trend, [{ syncedAt: baselineTime, memberCount: 2 }]);
  });
});
