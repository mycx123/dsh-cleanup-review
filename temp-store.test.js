import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createTempStore } from './temp-store.js';

const DAY = 86_400_000;
const START = Date.UTC(2030, 0, 1);

async function fixture(t, recycle) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-temp-store-test-')));
  const links = [];
  t.after(async () => {
    const removeLink = process.platform === 'win32' ? fs.rmdir : fs.unlink;
    for (const link of links) await removeLink(link);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  await fs.mkdir(workspace);
  let clock = START;
  const options = { stateDir, recycle, now: () => clock };
  const store = createTempStore(options);
  const task = { workspace, sessionId: 's_1', taskId: 'task-1' };
  return { root, workspace, stateDir, options, store, task, links, advance: ms => { clock += ms; },
    reserve: name => store.reserve({ ...task, name }) };
}

test('registers named files, persists exact metadata, and uses explicit last DSH use', async t => {
  const f = await fixture(t);
  const file = await f.reserve('结果 [new].txt');
  assert.equal(file.path, path.join(f.workspace, '.dsh-tmp', 's_1', 'task-1', '结果 [new].txt'));
  assert.equal(await fs.readFile(file.path, 'utf8'), '');
  const upload = path.join(f.workspace, 'upload.txt');
  await fs.writeFile(upload, 'untouched');
  assert.equal(await f.store.touchPath(upload), null);
  await fs.writeFile(file.path, 'abc');
  assert.deepEqual(await f.store.touchPath(file.path), file);
  f.advance(30 * DAY - 1);
  assert.deepEqual(await f.store.list(), []);
  f.advance(1);
  const other = createTempStore(f.options);
  assert.deepEqual(await other.list(), [{ id: file.id, name: '结果 [new].txt', sessionId: 's_1',
    bytes: 3, days: 30, workspace: f.workspace }]);
  assert.deepEqual(await other.touch({ id: file.id }), file);
  assert.deepEqual(await f.store.list(), []);
  assert.equal(await fs.readFile(upload, 'utf8'), 'untouched');
});

test('binds each preview to its metadata and reports partial recycle', async t => {
  const calls = [];
  const f = await fixture(t, async target => {
    calls.push(path.basename(target));
    if (path.basename(target) === 'stays.txt') throw new Error(target);
    await fs.rename(target, target + '.fictional-bin');
  });
  const edited = await f.reserve('edited.txt');
  const good = await f.reserve('good.txt');
  const stays = await f.reserve('stays.txt');
  f.advance(30 * DAY);
  const initial = await f.store.preview([edited.id, good.id, stays.id]);
  await fs.writeFile(edited.path, 'later');
  assert.deepEqual(await f.store.preview([edited.id]), []);
  await f.store.touch({ id: edited.id });
  f.advance(30 * DAY);
  const latest = await f.store.preview([edited.id]);
  assert.equal(latest.length, 1);
  const implicit = await f.store.recycle([edited.id]);
  assert.deepEqual(implicit.recycled, []);
  assert.equal(implicit.failed.length, 1);
  assert.deepEqual(calls, []);
  const { recycled, failed } = await f.store.recycle([edited.id, good.id, stays.id], initial);
  assert.deepEqual(recycled, [good.id]);
  assert.deepEqual(failed.map(row => row.id), [edited.id, stays.id]);
  assert.ok(failed.every(row => !row.error.includes(f.root)));
  assert.deepEqual(calls, ['good.txt', 'stays.txt']);
  assert.equal(await fs.readFile(edited.path, 'utf8'), 'later');
  assert.deepEqual(await f.store.recycle([edited.id], latest), { recycled: [edited.id], failed: [] });
  assert.deepEqual((await f.store.list()).map(row => row.id), [stays.id]);
  const stale = await f.store.recycle([stays.id], initial);
  assert.deepEqual(stale.recycled, []);
  assert.equal(stale.failed.length, 1);
  assert.deepEqual(calls, ['good.txt', 'stays.txt', 'edited.txt']);
});

test('rejects edit, replacement, and hard-link changes conservatively', async t => {
  const f = await fixture(t, () => assert.fail('An altered file reached the recycler'));
  const sameSize = await f.reserve('same-size.txt');
  await fs.writeFile(sameSize.path, 'abc');
  await f.store.touch({ id: sameSize.id });
  const replaced = await f.reserve('replaced.txt');
  const linked = await f.reserve('linked.txt');
  f.advance(30 * DAY);
  const ids = [sameSize.id, replaced.id, linked.id];
  const snapshot = await f.store.preview(ids);
  assert.equal(snapshot.length, 3);
  const before = await fs.stat(sameSize.path);
  await fs.writeFile(sameSize.path, 'xyz');
  await fs.utimes(sameSize.path, before.atime, before.mtime);
  await fs.rename(replaced.path, replaced.path + '.original');
  await fs.writeFile(replaced.path, '');
  await fs.link(linked.path, path.join(f.workspace, 'another-link.txt'));
  assert.deepEqual(await f.store.list(), []);
  await assert.rejects(f.store.touch({ id: replaced.id }), /replaced/);
  assert.equal((await f.store.recycle(ids, snapshot)).failed.length, 3);
});

test('keeps edited files only at an explicit, unoccupied workspace destination', async t => {
  const f = await fixture(t);
  const file = await f.reserve('working.txt');
  await fs.writeFile(file.path, 'latest work');
  const occupied = path.join(f.workspace, 'occupied.txt');
  await fs.writeFile(occupied, 'original');
  await assert.rejects(f.store.keep({ id: file.id, destination: 'occupied.txt' }), /already exists/);
  for (const destination of ['../other.txt', 'C:other.txt', '.dsh-tmp/file.txt', 'out.txt:stream']) {
    await assert.rejects(f.store.keep({ id: file.id, destination }), /workspace-relative/);
  }
  await fs.mkdir(path.join(f.workspace, 'keep'));
  const expected = path.join(f.workspace, 'keep', 'saved.txt');
  assert.deepEqual(await f.store.keep({ id: file.id, destination: 'keep/saved.txt' }),
    { id: file.id, path: expected });
  await assert.rejects(fs.stat(file.path), { code: 'ENOENT' });
  assert.equal(await fs.readFile(expected, 'utf8'), 'latest work');
  assert.equal(await fs.readFile(occupied, 'utf8'), 'original');
  await assert.rejects(f.store.touch({ id: file.id }), /not found/);
});

test('only adopts named managed files and excludes junctions and unsafe manifests', async t => {
  const f = await fixture(t);
  for (const sessionId of ['..', 'a/b', 'AUX', 's.id', 's 1']) {
    await assert.rejects(f.store.reserve({ ...f.task, sessionId, name: 'okay.txt' }), /valid session/);
  }
  for (const name of ['../escape.txt', 'CON.txt', 'x. ', 'data.txt:stream']) {
    await assert.rejects(f.reserve(name), /safe temporary filename/);
  }
  const managed = await f.reserve('existing.txt');
  await assert.rejects(f.reserve('existing.txt'), /already registered/);
  const sibling = path.join(path.dirname(managed.path), 'untracked.txt');
  const outside = path.join(f.workspace, 'outside.txt');
  await fs.writeFile(sibling, 'fixture');
  await fs.writeFile(outside, 'untouched');
  const adoptedSource = path.join(f.workspace, 'explicitly-marked.txt');
  const collision = path.join(f.workspace, 'existing.txt');
  await fs.writeFile(adoptedSource, 'eligible only after approval');
  await fs.writeFile(collision, 'collision must survive');
  await assert.rejects(f.store.adopt({ ...f.task, source: collision }), /already registered|already exists/);
  assert.equal(await fs.readFile(collision, 'utf8'), 'collision must survive');
  f.advance(30 * DAY);
  assert.deepEqual((await f.store.list()).map(row => row.name), ['existing.txt']);
  const adopted = await f.store.adopt({ ...f.task, source: sibling });
  assert.equal(adopted.path, sibling);
  const moved = await f.store.adopt({ ...f.task, source: adoptedSource });
  assert.equal(moved.path, path.join(path.dirname(managed.path), 'explicitly-marked.txt'));
  assert.equal(await fs.readFile(moved.path, 'utf8'), 'eligible only after approval');
  await assert.rejects(fs.stat(adoptedSource), { code: 'ENOENT' });
  assert.deepEqual((await f.store.list()).map(row => row.name), ['existing.txt']);
  const junction = path.join(f.workspace, 'redirect');
  const other = path.join(f.root, 'other');
  await fs.mkdir(other);
  await fs.symlink(other, junction, process.platform === 'win32' ? 'junction' : 'dir');
  f.links.push(junction);
  await assert.rejects(f.store.keep({ id: managed.id, destination: 'redirect/out.txt' }), /safe existing|reparse points/);
  const temp = path.dirname(path.dirname(path.dirname(managed.path)));
  await fs.rename(temp, temp + '.original');
  await fs.symlink(temp + '.original', temp, process.platform === 'win32' ? 'junction' : 'dir');
  f.links.push(temp);
  assert.deepEqual(await f.store.preview([managed.id]), []);
  await assert.rejects(f.reserve('new.txt'), /safe existing|reparse points/);
  const manifest = path.join(f.stateDir, 'temp-store.json');
  const state = JSON.parse(await fs.readFile(manifest, 'utf8'));
  state.entries[0].name = '..';
  await fs.writeFile(manifest, JSON.stringify(state));
  await assert.rejects(f.store.list(), /manifest is unsafe/);
  assert.equal(await fs.readFile(outside, 'utf8'), 'untouched');
});

test('serializes store instances and reports absent recycle confirmation', async t => {
  const f = await fixture(t, () => {});
  const second = createTempStore(f.options);
  const [a, b] = await Promise.all([
    f.reserve('a.txt'),
    second.reserve({ ...f.task, name: 'b.txt' }),
  ]);
  f.advance(30 * DAY);
  assert.deepEqual(new Set((await f.store.list()).map(row => row.id)), new Set([a.id, b.id]));
  const unpreviewed = await f.store.recycle([a.id]);
  assert.equal(unpreviewed.failed.length, 1);
  const snapshot = await f.store.preview([a.id]);
  const result = await f.store.recycle([a.id], snapshot);
  assert.deepEqual(result.recycled, []);
  assert.match(result.failed[0].error, /Recycle Bin/);
  assert.equal(await fs.readFile(a.path, 'utf8'), '');
});
