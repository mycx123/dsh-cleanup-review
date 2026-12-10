import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { applyConversationDeletion, planConversationDeletion } from './vendor/dsh-cache-cleaner/conversations.mjs'

const DAY = 86_400_000
const DEFAULT_DAYS = 30
const SESSION_DAYS = new Set([7, 15, DEFAULT_DAYS])

function sessionDays(days = DEFAULT_DAYS) {
  if (!SESSION_DAYS.has(days)) throw new Error('会话闲置天数请选择 7、15 或 30 天。')
  return days
}
const TOKEN_MS = 5 * 60_000
const ID = /^[\w-]{1,120}$/u

function idsFrom(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 100 || input.some(id => typeof id !== 'string' || !ID.test(id)) || new Set(input).size !== input.length) {
    throw new Error('请选择 1 至 100 个不同的项目。')
  }
  return [...input].sort()
}

function ageDays(stamp, now) {
  return Number.isFinite(stamp) && stamp > 0 ? Math.floor((now - stamp) / DAY) : -1
}

function lastPrompt(log) {
  for (let index = log.events.length - 1; index >= (log.inheritedEventCount ?? 0); index -= 1) {
    const event = log.events[index]
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') return event.time
  }
  return null
}

function displayTitle(summary) {
  const value = summary.projections?.values?.title
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value?.title === 'string' && value.title.trim()) return value.title.trim()
  return '会话 ' + summary.sessionId.slice(-8)
}

function inside(root, filename) {
  const relative = path.relative(root, filename)
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

async function fileVersion(root, filename) {
  if (!inside(root, filename)) throw new Error('删除计划包含会话存储区之外的路径。')
  const expected = path.join(await realpath(root), path.relative(root, filename))
  const actual = await realpath(filename)
  const info = await lstat(filename, { bigint: true })
  if (path.relative(expected, actual) !== '' || !info.isFile() || info.isSymbolicLink()) {
    throw new Error('删除计划包含链接或非常规文件。')
  }
  return [filename, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String)
}

export function createReview({ services, temp, dshHome, now = Date.now, planDeletion = planConversationDeletion, applyDeletion = applyConversationDeletion }) {
  const previews = new Map()
  let changes = Promise.resolve()
  const scans = new Map()

  function getContext() {
    const ctx = services()
    if (!ctx.workspaceRegistry || !ctx.sessions || !ctx.sessionQuery || !ctx.sessionController) {
      throw new Error('会话服务正在启动，请稍后刷新。')
    }
    return ctx
  }

  async function scheduledSessions(ctx) {
    const ids = new Set()
    if (typeof ctx.schedule?.list !== 'function') throw new Error('暂时无法核对活动定时任务。')
    for (let offset = 0; ; ) {
      const page = await ctx.schedule.list({ active: true, limit: 500, offset })
      if (!Array.isArray(page.items) || !Number.isInteger(page.total)) throw new Error('无法读取定时任务状态。')
      for (const task of page.items) {
        if (task.target?.sessionId) ids.add(task.target.sessionId)
        for (const id of task.involvedSessionIds ?? []) ids.add(id)
        if (task.lastDelivery?.targetSessionId) ids.add(task.lastDelivery.targetSessionId)
      }
      offset += page.items.length
      if (offset >= page.total) return ids
      if (!page.items.length) throw new Error('定时任务列表暂时不完整。')
    }
  }

  function knownState(ctx, id, activeSchedules, running = false) {
    const archived = ctx.workspaceRegistry.archivedSessionIds.includes(id)
    const pinned = ctx.workspaceRegistry.pinnedSessionIds.includes(id)
    const blockedReason = pinned ? '已置顶'
      : !activeSchedules ? '暂时无法核对定时任务'
      : activeSchedules.has(id) ? '关联启用中的定时任务'
      : running ? '仍有工作在运行'
      : ctx.sessions.get(id) != null ? '会话仍在内存中，重启后可重新检查'
      : undefined
    return { archived, ...(blockedReason ? { blockedReason } : {}) }
  }

  async function readStatus(minDays) {
    const ctx = getContext()
    const [listed, schedules, fileResult] = await Promise.allSettled([
      ctx.sessionController.list({}, AbortSignal.timeout(60_000)), scheduledSessions(ctx), temp.list(),
    ])
    const warnings = []
    if (listed.status === 'rejected') warnings.push('读取会话列表失败，可刷新重试。')
    if (schedules.status === 'rejected') warnings.push('无法核对定时任务，会话操作暂时暂停。')
    if (fileResult.status === 'rejected') warnings.push('读取临时文件登记失败，可刷新重试。')
    const names = new Map()
    const sessions = []
    for (const row of listed.value?.items ?? []) {
      if (!ID.test(row.sessionId) || row.parentSessionId || row.origin === 'subagent' || row.blank) continue
      const title = displayTitle(row)
      names.set(row.sessionId, title)
      const metadata = row.projections?.values?.sessionListMetadata
      let lastChatAt = metadata?.lastPromptAt
      if (lastChatAt == null && metadata?.lastPromptAt !== null && ageDays(row.updatedAt, now()) >= minDays && row.formatStatus !== 'migration-required') {
        try { lastChatAt = lastPrompt(await ctx.sessionQuery.readSession(row.sessionId)) } catch { continue }
      }
      const days = ageDays(lastChatAt, now())
      if (days < minDays || row.formatStatus === 'migration-required') continue
      const state = knownState(ctx, row.sessionId, schedules.value, row.running)
      sessions.push({ id: row.sessionId, title, lastChatAt, days, ...state })
    }
    sessions.sort((left, right) => right.days - left.days || left.lastChatAt - right.lastChatAt)
    const files = (fileResult.value ?? []).map(({ id, name, sessionId, bytes, days }) => ({ id, name, sessionId, bytes, days, sessionTitle: names.get(sessionId) }))
    return { ok: true, sessions, files, warnings }
  }

  function status(days) {
    const minDays = sessionDays(days)
    if (!scans.has(minDays)) scans.set(minDays, readStatus(minDays).finally(() => scans.delete(minDays)))
    return scans.get(minDays)
  }

  async function checkSessions(ctx, ids, requireArchived, minDays) {
    const active = await scheduledSessions(ctx)
    const checked = []
    for (const id of ids) {
      const state = knownState(ctx, id, active)
      if (state.blockedReason) throw new Error(state.blockedReason)
      if (requireArchived && !state.archived) throw new Error('请先归档所选会话。')
      const log = await ctx.sessionQuery.readSession(id)
      if (log.session.parentSession || log.session.origin === 'subagent') throw new Error('此入口仅处理主会话。')
      const lastChatAt = lastPrompt(log)
      if (ageDays(lastChatAt, now()) < minDays) throw new Error('会话时间已变化，请刷新候选列表。')
      const titleSnapshot = typeof ctx.sessionQuery.readTitleSnapshot === 'function' ? await ctx.sessionQuery.readTitleSnapshot(id) : null
      checked.push({ id, lastChatAt, title: displayTitle({ sessionId: id, projections: { values: { title: titleSnapshot?.title } } }) })
    }
    return checked
  }

  async function sessionPlan(ctx, ids) {
    const archive = ctx.workspaceRegistry.archivedSessionIds
    const plan = await planDeletion({ dshHome, sessionIds: ids, archivedIds: [...archive], cascade: false, includeArtifacts: false, includeTempDirs: false, isLive: id => ctx.sessions.get(id) != null })
    const targetIds = plan.targets.map(target => target.id).sort()
    if (JSON.stringify(targetIds) !== JSON.stringify(ids) || plan.targets.some(target => target.blocked || target.isGhost || !target.logPaths.length) || plan.attachments.length || plan.tempDirs.length) {
      throw new Error('插件无法生成完整且范围匹配的删除计划。请刷新后重试。')
    }
    const paths = [
      ...plan.targets.flatMap(target => target.logPaths.map(filename => [path.join(dshHome, 'sessions'), filename])),
      ...plan.projcacheFiles.map(entry => [path.join(dshHome, 'storages', 'session_projcache'), entry.path]),
    ]
    const fingerprint = JSON.stringify(await Promise.all(paths.sort((a, b) => a[1].localeCompare(b[1])).map(([root, filename]) => fileVersion(root, filename))))
    return { plan, fingerprint }
  }

  function remember(kind, ids, details) {
    const stamp = now()
    for (const [key, value] of previews) if (value.expiry <= stamp) previews.delete(key)
    while (previews.size >= 100) previews.delete(previews.keys().next().value)
    const token = randomUUID()
    previews.set(token, { kind, ids, details, expiry: stamp + TOKEN_MS })
    return token
  }

  function take(token, kind, ids) {
    const preview = previews.get(token)
    if (!preview || preview.expiry <= now() || preview.kind !== kind || JSON.stringify(preview.ids) !== JSON.stringify(ids)) {
      throw new Error('预览已过期或选项已变化，请重新预览。')
    }
    previews.delete(token)
    return preview.details
  }

  async function perform(input) {
    const ids = idsFrom(input?.ids)
    switch (input.action) {
      case 'archive': {
        const ctx = getContext()
        await checkSessions(ctx, ids, false, sessionDays(input.days))
        const active = await scheduledSessions(ctx)
        for (const id of ids) {
          const state = knownState(ctx, id, active)
          if (state.blockedReason) throw new Error(state.blockedReason)
          if (!state.archived) await ctx.workspaceRegistry.archiveSession(id)
        }
        return { ok: true, message: '所选会话已归档。' }
      }
      case 'session-preview': {
        const ctx = getContext()
        const minDays = sessionDays(input.days)
        const rows = await checkSessions(ctx, ids, true, minDays)
        const { plan, fingerprint } = await sessionPlan(ctx, ids)
        const items = rows.map(row => ({ ...row, bytes: plan.targets.find(target => target.id === row.id).sizeBytes }))
        return { ok: true, items, message: '将删除所列会话的聊天日志和显示缓存。此操作不可撤销。', token: remember('session', ids, { fingerprint, minDays, times: rows.map(row => row.lastChatAt) }) }
      }
      case 'session-delete': {
        const confirmation = take(input.token, 'session', ids)
        const ctx = getContext()
        const current = await checkSessions(ctx, ids, true, confirmation.minDays)
        const { plan, fingerprint } = await sessionPlan(ctx, ids)
        if (confirmation.fingerprint !== fingerprint || current.some((row, index) => row.lastChatAt !== confirmation.times[index])) {
          throw new Error('会话内容或待删文件已变化，请重新预览。')
        }
        const registry = ctx.workspaceRegistry
        if (typeof registry.unarchiveSession !== 'function' || typeof registry.list !== 'function') throw new Error('工作区登记服务暂时不可用。')
        const scheduled = await scheduledSessions(ctx)
        for (const id of ids) {
          const state = knownState(ctx, id, scheduled)
          if (!state.archived || state.blockedReason) throw new Error('所选会话的状态已变化，请重新预览。')
        }
        const result = await applyDeletion(plan, { dshHome, registry: {
          unarchive: id => registry.unarchiveSession(id),
          async detachWorkspaceSlot(id) {
            for (const entity of registry.list()) {
              if (entity.record.sessionIds.includes(id)) await entity.detachSession(id)
            }
          },
        } })
        const count = result.deleted.sessions
        const issues = result.skipped.length + Math.max(0, result.warnings.length - plan.warnings.length)
        return { ok: true, message: '已删除 ' + count + ' 条会话。' + (issues || count !== ids.length ? ' 有部分操作未完成，请刷新查看。' : '') }
      }
      case 'file-preview': {
        const items = await temp.preview(ids)
        if (items.length !== ids.length || items.some(item => !ids.includes(item.id))) throw new Error('临时文件列表已变化，请刷新后重新选择。')
        return { ok: true, items: items.map(({ id, name, bytes }) => ({ id, name, bytes })), message: '可从 Windows 回收站恢复这些文件。', token: remember('file', ids, items) }
      }
      case 'file-recycle': {
        const snapshot = take(input.token, 'file', ids)
        const result = await temp.recycle(ids, snapshot)
        return { ok: true, message: '已将 ' + result.recycled.length + ' 个文件移入 Windows 回收站。' + (result.failed.length ? ' 有 ' + result.failed.length + ' 个文件未处理：' + result.failed.map(item => item.error).join('；') : '') }
      }
      case 'file-keep': {
        if (ids.length !== 1 || typeof input.destination !== 'string') throw new Error('请选择一个文件并填写工作区内的保存路径。')
        await temp.keep({ id: ids[0], destination: input.destination })
        return { ok: true, message: '已移入你指定的保留位置。' }
      }
      default:
        throw new Error('未知操作。')
    }
  }

  async function action(input) {
    const operation = changes.then(() => perform(input))
    changes = operation.catch(() => {})
    return operation
  }

  return { status, action }
}
