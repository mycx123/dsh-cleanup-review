import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { createReview } from './review.js'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 4, 12)
const human = time => ({ type: 'user/message', data: { source: { kind: 'user' } }, time })

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cleanup-review-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const archived = ['old-session', 'child-session', 'changed-session', 'scheduled-session']
  const pinned = ['pinned-session']
  const logs = new Map()
  const files = new Map()
  const live = new Set()
  const detached = []
  for (const [id, days, parent] of [
    ['old-session', 301], ['fresh-session', 29], ['unarchived-session', 30], ['pinned-session', 35],
    ['scheduled-session', 50], ['changed-session', 60], ['child-session', 99, 'old-session'],
    ['six-day-session', 6], ['seven-day-session', 7], ['fourteen-day-session', 14], ['fifteen-day-session', 15],
  ]) {
    const dir = path.join(home, 'sessions', 'fixture-workspace', id)
    await mkdir(dir, { recursive: true })
    const filename = path.join(dir, 'session.v1.jsonl.zstd')
    const header = { type: 'session', id, createdAt: NOW - 400 * DAY, ...(parent ? { parentSession: parent, origin: 'subagent' } : {}) }
    const events = [human(NOW - days * DAY), { type: 'user/message', data: { source: { kind: 'schedule' } }, time: NOW - 1 }]
    await writeFile(filename, zstdCompressSync(Buffer.from([header, ...events].map(event => JSON.stringify(event)).join('\n') + '\n')))
    logs.set(id, { session: header, events })
    files.set(id, filename)
  }
  const projectionDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  const attachmentsDir = path.join(home, 'attachments')
  await mkdir(projectionDir, { recursive: true })
  await mkdir(attachmentsDir, { recursive: true })
  const projection = path.join(projectionDir, 'old-session.json')
  const attachment = path.join(attachmentsDir, 'keep.png')
  const ordinaryFile = path.join(path.dirname(files.get('old-session')), 'ordinary.txt')
  await Promise.all([writeFile(projection, '{}'), writeFile(attachment, 'fixture'), writeFile(ordinaryFile, 'fixture')])
  const workspaceRegistry = {
    archivedSessionIds: archived,
    pinnedSessionIds: pinned,
    async archiveSession(id) { archived.push(id) },
    async unarchiveSession(id) { archived.splice(archived.indexOf(id), 1) },
    list: () => [{ record: { sessionIds: [...logs.keys()] }, async detachSession(id) { detached.push(id) } }],
  }
  const ctx = {
    workspaceRegistry,
    sessions: { get: id => live.has(id) ? {} : undefined },
    schedule: { list: async () => ({ items: [{ target: { sessionId: 'scheduled-session' } }], total: 1 }) },
    sessionQuery: {
      readSession: async id => logs.get(id),
      readTitleSnapshot: async id => ({ title: { title: id } }),
    },
    sessionController: {
      list: async () => ({ items: Array.from(logs, ([sessionId, log]) => ({
        sessionId, updatedAt: log.events[0].time, parentSessionId: log.session.parentSession, origin: log.session.origin,
        projections: { values: { title: { title: sessionId }, sessionListMetadata: { lastPromptAt: log.events[0].time } } },
      })) }),
    },
  }
  const temp = {
    list: async () => [],
    preview: async ids => ids.map(id => ({ id, name: 'temp.txt', bytes: 1 })),
    recycle: async (ids, snapshot) => ({ recycled: snapshot.map(item => item.id), failed: [] }),
  }
  let now = NOW
  const review = createReview({ services: () => ctx, temp, dshHome: home, now: () => now })
  return { review, files, projection, attachment, ordinaryFile, detached, logs, live, setNow(value) { now = value } }
}

const action = (review, kind, ids, other = {}) => review.action({ action: kind, ids, ...other })

test('31+ and 30-day fixture sessions surface; pinned, scheduled and live are blocked', async t => {
  const f = await fixture(t)
  f.live.add('changed-session')
  const { sessions } = await f.review.status()
  assert.equal(sessions.find(row => row.id === 'old-session').days, 301)
  assert.equal(sessions.find(row => row.id === 'unarchived-session').days, 30)
  assert.equal(sessions.some(row => ['fresh-session', 'child-session'].includes(row.id)), false)
  for (const id of ['pinned-session', 'changed-session', 'scheduled-session']) {
    assert.ok(sessions.find(row => row.id === id).blockedReason)
    await assert.rejects(action(f.review, 'archive', [id]))
  }
  await assert.rejects(action(f.review, 'session-preview', ['unarchived-session']), /先归档/)
  await action(f.review, 'archive', ['unarchived-session'])
  assert.ok((await action(f.review, 'session-preview', ['unarchived-session'])).token)
})

test('7, 15 and 30 days filter independently and govern archive and deletion', async t => {
  const f = await fixture(t)
  const [week, fortnight, month] = await Promise.all([7, 15, 30].map(days => f.review.status(days)))
  for (const [result, expected] of [[week, [29, 15, 14, 7]], [fortnight, [29, 15]], [month, []]]) {
    assert.deepEqual(result.sessions.map(row => row.days).filter(days => days < 30), expected)
  }
  assert.throws(() => f.review.status(14), /请选择/)
  for (const [days, id] of [[7, 'seven-day-session'], [15, 'fifteen-day-session']]) {
    const ids = [id]
    await assert.rejects(action(f.review, 'archive', ids), /会话时间已变化/)
    await assert.rejects(action(f.review, 'archive', ids, { days: 0 }), /请选择/)
    await action(f.review, 'archive', ids, { days })
    await assert.rejects(action(f.review, 'session-preview', ids), /会话时间已变化/)
    const { token } = await action(f.review, 'session-preview', ids, { days })
    await action(f.review, 'session-delete', ids, { token })
    await assert.rejects(access(f.files.get(id)), { code: 'ENOENT' })
  }
})

test('real cleaner only deletes the previewed main conversation and its projection', async t => {
  const f = await fixture(t)
  const ids = ['old-session']
  const { token, items, message } = await action(f.review, 'session-preview', ids)
  assert.equal(items[0].id, ids[0])
  assert.match(message, /不可撤销/)
  await access(f.files.get(ids[0]))
  await assert.rejects(action(f.review, 'session-delete', ['changed-session'], { token }), /选项已变化/)
  await action(f.review, 'session-delete', ids, { token })
  await assert.rejects(access(f.files.get(ids[0])), { code: 'ENOENT' })
  await assert.rejects(access(f.projection), { code: 'ENOENT' })
  await Promise.all([f.attachment, f.ordinaryFile, f.files.get('child-session')].map(file => access(file)))
  assert.deepEqual(f.detached, ids)
  await assert.rejects(action(f.review, 'session-delete', ids, { token }), /预览已过期/)
})

test('a newer human prompt, expiry, and a changed log block stale confirmation', async t => {
  const f = await fixture(t)
  const ids = ['changed-session']
  let preview = await action(f.review, 'session-preview', ids)
  f.logs.get(ids[0]).events.push(human(NOW))
  await assert.rejects(action(f.review, 'session-delete', ids, preview), /会话时间已变化/)
  f.logs.get(ids[0]).events.pop()
  preview = await action(f.review, 'session-preview', ids)
  f.setNow(NOW + 301_000)
  await assert.rejects(action(f.review, 'session-delete', ids, preview), /预览已过期/)
  preview = await action(f.review, 'session-preview', ids)
  await writeFile(f.files.get(ids[0]), zstdCompressSync(Buffer.from('{"type":"session","id":"changed-session"}\n')))
  await assert.rejects(action(f.review, 'session-delete', ids, preview), /待删文件已变化/)
  await access(f.files.get(ids[0]))
})

test('temporary file confirmation is separate and single use', async t => {
  const f = await fixture(t)
  const ids = ['file-a']
  const { token } = await action(f.review, 'file-preview', ids)
  await assert.rejects(action(f.review, 'session-delete', ids, { token }), /预览已过期/)
  const result = await action(f.review, 'file-recycle', ids, { token })
  assert.match(result.message, /1 个文件/)
  await assert.rejects(action(f.review, 'file-recycle', ids, { token }), /预览已过期/)
})
