import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';

test('changes name search supports Chinese and contiguous pinyin initials before pagination', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'org-radar-changes-test-'));
  const envBefore = { ...process.env };
  process.env.ORG_RADAR_DATA_DIR = directory;
  process.env.ORG_RADAR_DB_PATH = path.join(directory, 'test.sqlite');
  const { initDb, closeDb } = await import('../src/db/connection.js');
  const { default: changeRoutes } = await import('../src/routes/changes.js');
  const db = initDb();
  const app = express();
  app.use('/api', changeRoutes);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
    process.env = envBefore;
    rmSync(directory, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/changes`;

  const insert = db.prepare(`INSERT INTO change_events
    (id, type, user_id, person_name, occurred_at, detected_at, from_departments_json,
      to_departments_json, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const [id, name, type, time, dept] of [
    ['long-old', '龙海文', 'person_removed', '2026-10-20T00:00:00.000Z', 'a'],
    ['long-new', '龙海文', 'title_changed', '2026-10-21T00:00:00.000Z', 'b'],
    ['unrelated', '王小明', 'person_added', '2026-10-22T00:00:00.000Z', 'a'],
    ['zhang', '张三', 'person_added', '2026-10-23T00:00:00.000Z', 'b'],
    ['liu-han-san', '刘汉三', 'person_added', '2026-10-23T01:00:00.000Z', 'a'],
    ['liu-hong-qin', '刘洪琴', 'person_added', '2026-10-23T02:00:00.000Z', 'a'],
    ['luo-ao-sheng', '罗澳生', 'person_added', '2026-10-23T03:00:00.000Z', 'b'],
    ['luo-qian', '罗倩', 'person_added', '2026-10-23T04:00:00.000Z', 'b'],
  ]) {
    const departments = JSON.stringify([{ deptId: dept }]);
    insert.run(id, type, id, name, time, time, departments, departments, type, time);
  }
  // These historical events intentionally have no corresponding persons rows.
  for (const id of ['a', 'b']) {
    db.prepare(`INSERT INTO departments (dept_id, dept_name, dept_path, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)`).run(id, id, id, '2026-10-20', '2026-10-20');
  }

  async function search(query: string, filters: Record<string, string> = {}) {
    const params = new URLSearchParams({ search: query, ...filters });
    const response = await fetch(`${base}?${params}`);
    assert.equal(response.status, 200);
    return response.json();
  }

  for (const query of ['龙海', '海文', '龙', ' 海\t文 ', 'lhw', 'hw', 'LHW', ' l H\tw ']) {
    await t.test(`${JSON.stringify(query)} matches 龙海文`, async () => {
      const result = await search(query);
      assert.equal(result.total, 2);
      assert.deepEqual(result.changes.map((row: { id: string }) => row.id), ['long-new', 'long-old']);
      assert.ok(result.changes.every((row: { personName: string }) => row.personName === '龙海文'));
    });
  }

  const initialsCases: [string, string[]][] = [
    ['l', ['long-old', 'long-new', 'liu-han-san', 'liu-hong-qin', 'luo-ao-sheng', 'luo-qian']],
    ['h', ['long-old', 'long-new', 'liu-han-san', 'liu-hong-qin']],
    ['s', ['zhang', 'liu-han-san', 'luo-ao-sheng']],
    ['lh', ['long-old', 'long-new', 'liu-han-san', 'liu-hong-qin']],
    ['hs', ['liu-han-san']],
    ['lhs', ['liu-han-san']],
    [' L H\tS ', ['liu-han-san']],
    ['q', ['liu-hong-qin', 'luo-qian']],
    ['hq', ['liu-hong-qin']],
    [' H Q ', ['liu-hong-qin']],
    ['lq', ['luo-qian']],
    ['a', ['luo-ao-sheng']],
    [' A ', ['luo-ao-sheng']],
    ['洪', ['liu-hong-qin']],
    [' 洪 琴 ', ['liu-hong-qin']],
  ];
  for (const [query, expectedIds] of initialsCases) {
    await t.test(`${JSON.stringify(query)} matches only the expected events`, async () => {
      const result = await search(query);
      assert.equal(result.total, expectedIds.length);
      assert.deepEqual(result.changes.map((row: { id: string }) => row.id).sort(), [...expectedIds].sort());
      assert.equal(result.hasMore, false);
    });
  }

  for (const query of ['ls', 'lw', 'longhaiwen', 'liuhansan', 'liuhongqin', ' LIU HONG QIN ', 'hong', 'ao', 'zs%', '_', '%', '洪%']) {
    await t.test(`${JSON.stringify(query)} cannot match skipped initials, full pinyin or wildcards`, async () => {
      const result = await search(query);
      assert.equal(result.total, 0);
      assert.deepEqual(result.changes, []);
      assert.equal(result.hasMore, false);
    });
  }

  await t.test('unrelated letters do not match', async () => {
    const result = await search('xyzq');
    assert.equal(result.total, 0);
    assert.deepEqual(result.changes, []);
    assert.equal(result.hasMore, false);
  });

  await t.test('initials use the first letter rather than the whole consonant', async () => {
    const result = await search('zs');
    assert.equal(result.total, 1);
    assert.equal(result.changes[0].personName, '张三');
  });

  await t.test('total, hasMore and pages reflect matched events only', async () => {
    const first = await search('lhw', { limit: '1' });
    assert.equal(first.total, 2);
    assert.equal(first.hasMore, true);
    assert.equal(first.changes[0].id, 'long-new');
    const second = await search('lhw', { limit: '1', page: '2' });
    assert.equal(second.total, 2);
    assert.equal(second.hasMore, false);
    assert.equal(second.changes[0].id, 'long-old');
  });

  await t.test('initials search combines with type, date and department filters', async () => {
    const result = await search('lhw', {
      type: 'person_removed', deptId: 'a', startDate: '2026-10-20', endDate: '2026-10-20T23:59:59.999Z',
    });
    assert.equal(result.total, 1);
    assert.equal(result.changes[0].id, 'long-old');
    assert.equal((await search('lhw', { deptId: 'missing' })).total, 0);
    assert.equal((await search('lhw', { type: 'person_added' })).total, 0);
  });

  await t.test('empty and whitespace queries preserve the unfiltered list', async () => {
    for (const query of ['', ' \t ']) {
      assert.equal((await search(query)).total, 8);
    }
  });
});
