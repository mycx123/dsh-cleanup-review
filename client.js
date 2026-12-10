window.__ModuleLoader__.load({
  id: 'dsh-cleanup-review',
  factory: (require) => {
    const { createElement: h, useCallback, useEffect, useId, useRef, useState } = require('react')
    const route = '/api/cleanup-review/status'
    const day = 24 * 60 * 60 * 1000
    const sessionDays = [7, 15, 30]
    const { IconArchiveOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives')
    const styles = `
      .dsh-cleanup-review {
        --cleanup-border: var(--dsw-alias-line-primary, #d6d6d6);
        --cleanup-muted: var(--dsw-alias-label-secondary, GrayText);
        --cleanup-error: var(--dsw-alias-state-error-primary, #b33c48);
        box-sizing: border-box;
        width: 100%;
        height: 100%;
        min-width: 0;
        overflow: auto;
        padding: 12px;
        color: var(--dsw-alias-label-primary, CanvasText);
        background: var(--dsw-alias-bg-base, Canvas);
        font: 13px/1.5 system-ui, sans-serif;
      }
      .dsh-cleanup-review * { box-sizing: border-box; }
      .dsh-cleanup-review button, .dsh-cleanup-review select, .dsh-cleanup-review input[type=text] {
        min-height: 28px;
        padding: 3px 9px;
        border: 1px solid var(--cleanup-border);
        border-radius: 6px;
        color: inherit;
        background: var(--dsw-alias-bg-base, Canvas);
        font: inherit;
      }
      .dsh-cleanup-review button:enabled { cursor: pointer; }
      .dsh-cleanup-review button:enabled:hover {
        background: var(--dsw-alias-bg-layer-1, color-mix(in srgb, CanvasText 7%, Canvas));
      }
      .dsh-cleanup-review button:disabled { opacity: .55; }
      .dsh-cleanup-review :is(button, input, select):focus-visible {
        outline: 2px solid var(--dsw-alias-brand-standard, Highlight);
        outline-offset: 2px;
      }
      .dsh-cleanup-review header, .dsh-cleanup-review .cleanup-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .dsh-cleanup-review header { justify-content: flex-end; }
      .dsh-cleanup-review :is(h3, p) { margin: 0; }
      .dsh-cleanup-review h3 { font-size: 13px; }
      .dsh-cleanup-review section { margin-top: 12px; padding-top: 9px; border-top: 1px solid var(--cleanup-border); }
      .dsh-cleanup-review ul { list-style: none; padding: 0; margin: 4px 0 6px; }
      .dsh-cleanup-review .cleanup-row { display: flex; align-items: flex-start; gap: 6px; padding: 4px 0; }
      .dsh-cleanup-review .cleanup-row + .cleanup-row { border-top: 1px solid var(--cleanup-border); }
      .dsh-cleanup-review .cleanup-row label { display: flex; align-items: flex-start; gap: 6px; flex: 1; min-width: 0; }
      .dsh-cleanup-review .cleanup-row input { flex: none; width: 16px; height: 16px; margin: 2px 0 0; }
      .dsh-cleanup-review .cleanup-row > button { flex: none; }
      .dsh-cleanup-review :is(.cleanup-detail, li, p) { overflow-wrap: anywhere; }
      .dsh-cleanup-review .cleanup-meta { display: block; color: var(--cleanup-muted); font-size: 12px; }
      .dsh-cleanup-review .cleanup-message, .dsh-cleanup-review .cleanup-actions { margin-top: 6px; }
      .dsh-cleanup-review .cleanup-warning { color: var(--cleanup-error); }
      .dsh-cleanup-review .cleanup-confirm { border: 1px solid var(--cleanup-border); border-radius: 7px; padding: 8px; }
      .dsh-cleanup-review .cleanup-confirm ul { list-style: disc; padding-left: 20px; max-height: 110px; overflow: auto; }
      .dsh-cleanup-review input[type=text] { display: block; width: 100%; margin: 2px 0 6px; }
      .dsh-cleanup-review .cleanup-danger { color: var(--cleanup-error); border-color: currentColor; }
    `

    async function request(payload, signal, days) {
      const url = payload ? route : route + '?days=' + days
      const response = await fetch(url, payload ? {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      } : { cache: 'no-store', signal })
      const body = await response.json().catch(() => null)
      if (!response.ok || body?.ok !== true) throw new Error(body?.error || 'HTTP ' + response.status)
      return body
    }

    function sessionTitle(session) {
      return session.title?.trim() || session.id
    }

    function labelFor(item) {
      return item.title || item.name || item.id
    }

    function dateText(value) {
      if (value == null || value === '') return '日期未知'
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? '日期未知' : date.toLocaleDateString('zh-CN')
    }

    function sizeText(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return ''
      if (bytes < 1024) return bytes + ' B'
      if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB'
      if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MiB'
      return (bytes / 1024 ** 3).toFixed(1) + ' GiB'
    }

    function select(setSelection, id, checked) {
      setSelection((previous) => {
        const next = new Set(previous)
        if (checked) next.add(id)
        else next.delete(id)
        return next
      })
    }

    function relativeDestination(value) {
      const path = value.trim().replace(/\\/g, '/')
      if (path.split('/').some((part) => !part || part === '.' || part === '..' || /[:*?"<>|\x00-\x1f]/.test(part))) return ''
      return path
    }

    function previewFor(body, action, requestedIds) {
      if (typeof body.token !== 'string' || !body.token || !Array.isArray(body.items) || !body.items.length) {
        throw new Error('预览未返回可处理的项目，请刷新后重试。')
      }
      const ids = new Set(body.items.map((item) => item?.id))
      if (ids.size !== body.items.length || [...ids].some((id) => !requestedIds.includes(id))) {
        throw new Error('预览项目与所选项目不一致，请刷新后重试。')
      }
      return { action, ids: [...ids], token: body.token, items: body.items, requested: requestedIds.length, message: body.message }
    }

    function ReviewList({ headingId, title, rows, empty, actions }) {
      return h('section', { 'aria-labelledby': headingId },
        h('h3', { id: headingId }, title),
        rows.length ? h('ul', null, rows) : h('p', { className: 'cleanup-meta' }, empty),
        h('div', { className: 'cleanup-actions' }, actions))
    }

    function ReviewRow({ label, detail, blocked, selected, onSelect, onOpen, busy }) {
      return h('li', { className: 'cleanup-row' },
        h('label', null,
          h('input', {
            type: 'checkbox', 'aria-label': blocked ? label + '，' + blocked : label,
            checked: selected, disabled: !!blocked || busy, onChange: (event) => onSelect(event.target.checked),
          }),
          h('span', { className: 'cleanup-detail' }, label,
            h('span', { className: 'cleanup-meta' }, detail),
            blocked && h('span', { className: 'cleanup-meta cleanup-warning' }, blocked))),
        onOpen && h('button', { type: 'button', disabled: busy, onClick: onOpen, 'aria-label': '打开会话 ' + label }, '打开'))
    }

    function CleanupReview({ visible, openSession, refreshSessions }) {
      const id = useId()
      const panel = useRef(null)
      const confirmFocus = useRef(null)
      const returnFocus = useRef(null)
      const activeRead = useRef(null)
      const activeWrite = useRef(null)
      const [status, setStatus] = useState(null)
      const [minDays, setMinDays] = useState(30)
      const [reading, setReading] = useState(false)
      const [readError, setReadError] = useState('')
      const [sessionSelection, setSessionSelection] = useState(() => new Set())
      const [fileSelection, setFileSelection] = useState(() => new Set())
      const [pending, setPending] = useState(null)
      const [destination, setDestination] = useState('')
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [actionError, setActionError] = useState('')

      const readStatus = useCallback(async () => {
        if (activeRead.current || activeWrite.current) return
        const controller = new AbortController()
        activeRead.current = controller
        setReading(true)
        setReadError('')
        try {
          const data = await request(null, controller.signal, minDays)
          if (controller.signal.aborted) return
          if (!Array.isArray(data.sessions) || !Array.isArray(data.files)) throw new Error('状态数据格式无效。')
          const sessions = data.sessions.filter((session) => session.days >= minDays)
          const selectableSessions = new Set(sessions.filter((session) => !session.blockedReason).map((session) => session.id))
          const fileIds = new Set(data.files.map((file) => file.id))
          setStatus({ minDays, sessions, files: data.files, warnings: Array.isArray(data.warnings) ? data.warnings : [] })
          setSessionSelection((previous) => new Set([...previous].filter((selected) => selectableSessions.has(selected))))
          setFileSelection((previous) => new Set([...previous].filter((selected) => fileIds.has(selected))))
        } catch (error) {
          if (!controller.signal.aborted) setReadError('读取待清理项目失败。' + error.message)
        } finally {
          if (activeRead.current === controller) {
            activeRead.current = null
            setReading(false)
          }
        }
      }, [minDays])

      useEffect(() => () => {
        activeRead.current?.abort()
        activeRead.current = null
        activeWrite.current?.abort()
        activeWrite.current = null
      }, [])

      useEffect(() => {
        if (!visible) return
        void readStatus()
        const timer = window.setInterval(readStatus, day)
        return () => window.clearInterval(timer)
      }, [visible, readStatus])

      useEffect(() => {
        if (!visible || busy || reading) return
        if (pending) {
          confirmFocus.current?.focus()
        } else if (returnFocus.current) {
          const trigger = returnFocus.current
          returnFocus.current = null
          if (trigger.isConnected && !trigger.disabled) trigger.focus()
          else panel.current?.focus()
        }
      }, [pending, busy, reading, visible])

      function dismissConfirmation() {
        setPending(null)
        setActionError('')
      }

      async function perform(action, ids, extra = {}) {
        if (activeWrite.current || activeRead.current || !ids.length) return
        const controller = new AbortController()
        activeWrite.current = controller
        setBusy(true)
        setNotice('')
        setActionError('')
        const preview = action === 'session-preview' || action === 'file-preview'
        try {
          const body = await request({ action, ids, ...extra }, controller.signal)
          if (controller.signal.aborted) return
          if (preview) {
            setPending(previewFor(body, action === 'session-preview' ? 'session-delete' : 'file-recycle', ids))
          } else {
            setPending(null)
            setNotice(body.message || '操作已完成。')
            const setSelection = action === 'archive' || action === 'session-delete' ? setSessionSelection : setFileSelection
            const completed = new Set(ids)
            setSelection((previous) => new Set([...previous].filter((selected) => !completed.has(selected))))
            if (action === 'session-delete') void Promise.resolve().then(refreshSessions).catch(() => {})
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            if (action === 'session-delete' || action === 'file-recycle') setPending(null)
            setActionError('操作失败。' + error.message)
          }
        } finally {
          if (activeWrite.current === controller) {
            activeWrite.current = null
            setBusy(false)
            if (!preview) void readStatus()
          }
        }
      }

      function beginConfirmation(event, action, items) {
        returnFocus.current = event.currentTarget
        setNotice('')
        setActionError('')
        setDestination(action === 'file-keep' ? items[0].name.split(/[\\/]/).pop() : '')
        setPending({ action, ids: items.map((item) => item.id), items })
      }

      function beginPreview(event, action, items) {
        returnFocus.current = event.currentTarget
        const extra = action === 'session-preview' ? { days: minDays } : {}
        void perform(action, items.map((item) => item.id), extra)
      }

      function confirm(event) {
        event.preventDefault()
        if (pending.action === 'file-keep') {
          const path = relativeDestination(destination)
          if (!path) {
            setActionError('请输入工作区内的相对文件路径，例如 保留.txt。')
            confirmFocus.current?.focus()
            return
          }
          void perform(pending.action, pending.ids, { destination: path })
        } else {
          const extra = pending.action === 'archive' ? { days: minDays } : { token: pending.token }
          void perform(pending.action, pending.ids, extra)
        }
      }

      async function review(session) {
        try {
          await openSession(session.id)
        } catch (error) {
          setActionError('无法打开该会话。' + error.message)
        }
      }

      const locked = busy || reading
      const sessions = status?.minDays === minDays ? status.sessions : []
      const files = status?.files || []
      const chosenSessions = sessions.filter((session) => sessionSelection.has(session.id) && !session.blockedReason)
      const archiveItems = chosenSessions.filter((session) => !session.archived)
      const deleteItems = chosenSessions.filter((session) => session.archived)
      const chosenFiles = files.filter((file) => fileSelection.has(file.id))
      const sessionRows = sessions.map((session) => h(ReviewRow, {
        key: session.id,
        label: sessionTitle(session),
        detail: '最后对话 ' + dateText(session.lastChatAt) + ' · ' + session.days + ' 天 · ' + (session.archived ? '已归档' : '未归档'),
        blocked: session.blockedReason,
        selected: !session.blockedReason && sessionSelection.has(session.id),
        onSelect: (checked) => select(setSessionSelection, session.id, checked),
        onOpen: openSession && !session.archived ? () => review(session) : null,
        busy: locked || !!pending,
      }))
      const fileRows = files.map((file) => h(ReviewRow, {
        key: file.id,
        label: file.name,
        detail: [file.sessionTitle || file.sessionId, sizeText(file.bytes), file.days + ' 天'].filter(Boolean).join(' · '),
        selected: fileSelection.has(file.id),
        onSelect: (checked) => select(setFileSelection, file.id, checked),
        busy: locked || !!pending,
      }))
      const unavailable = locked || !!pending || !!readError
      const confirmation = pending && {
        archive: ['确认归档会话', '确认归档'],
        'session-delete': ['确认删除会话', '确认删除'],
        'file-recycle': ['确认将临时文件移入回收站', '确认移入回收站'],
        'file-keep': ['保留临时文件', '确认保留'],
      }[pending?.action]

      return h('div', {
        className: 'dsh-cleanup-review', role: 'region', lang: 'zh-CN', 'aria-label': '待清理', ref: panel, tabIndex: -1,
        onKeyDown: (event) => {
          if (event.key !== 'Escape' || busy || !pending) return
          event.stopPropagation()
          dismissConfirmation()
        },
      },
        h('style', null, styles),
        h('header', null,
          h('label', { htmlFor: id + '-session-days' }, '会话闲置至少'),
          h('select', {
            id: id + '-session-days', value: minDays, disabled: locked || !!pending,
            onChange: (event) => {
              setSessionSelection(new Set())
              setMinDays(Number(event.target.value))
            },
          }, sessionDays.map((days) => h('option', { key: days, value: days }, days + ' 天'))),
          h('button', { type: 'button', disabled: locked || !!pending, onClick: readStatus }, '刷新')),
        reading && h('p', { className: 'cleanup-meta', role: 'status' }, '正在读取…'),
        readError && h('p', { className: 'cleanup-message cleanup-warning', role: 'alert' }, readError),
        status?.warnings.map((warning, index) => h('p', { key: index, className: 'cleanup-message cleanup-warning' },
          typeof warning === 'string' ? warning : warning?.message || JSON.stringify(warning))),
        status?.minDays === minDays && h(ReviewList, {
          headingId: id + '-sessions', title: '闲置 ' + minDays + ' 天及以上的会话（' + sessions.length + '）', rows: sessionRows,
          empty: '没有待清理的会话。',
          actions: [
            h('button', { key: 'archive', type: 'button', disabled: unavailable || !archiveItems.length,
              onClick: (event) => beginConfirmation(event, 'archive', archiveItems) }, '归档' + (archiveItems.length ? '（' + archiveItems.length + '）' : '')),
            h('button', { key: 'delete', type: 'button', disabled: unavailable || !deleteItems.length,
              onClick: (event) => beginPreview(event, 'session-preview', deleteItems) }, '预览删除' + (deleteItems.length ? '（' + deleteItems.length + '）' : '')),
          ],
        }),
        status && h(ReviewList, {
          headingId: id + '-files', title: '临时文件（' + files.length + '）', rows: fileRows, empty: '没有待清理的临时文件。',
          actions: [
            h('button', { key: 'keep', type: 'button', disabled: unavailable || chosenFiles.length !== 1,
              onClick: (event) => beginConfirmation(event, 'file-keep', chosenFiles) }, '保留单个文件'),
            h('button', { key: 'recycle', type: 'button', disabled: unavailable || !chosenFiles.length,
              onClick: (event) => beginPreview(event, 'file-preview', chosenFiles) }, '预览回收' + (chosenFiles.length ? '（' + chosenFiles.length + '）' : '')),
          ],
        }),
        notice && h('p', { className: 'cleanup-message', role: 'status' }, notice),
        actionError && h('p', { id: id + '-action-error', className: 'cleanup-message cleanup-warning', role: 'alert' }, actionError),
        pending && h('section', { className: 'cleanup-confirm', 'aria-labelledby': id + '-confirm' },
          h('h3', { id: id + '-confirm', tabIndex: pending.action === 'file-keep' ? undefined : -1,
            ref: pending.action === 'file-keep' ? undefined : confirmFocus }, confirmation[0]),
          pending.message && h('p', { className: 'cleanup-meta' }, pending.message),
          pending.requested > pending.items.length && h('p', { className: 'cleanup-meta' },
            '所选 ' + pending.requested + ' 项中有 ' + pending.items.length + ' 项可以处理。'),
          h('ul', null, pending.items.map((item) => h('li', { key: item.id }, labelFor(item),
            Number.isFinite(item.bytes) ? ' · ' + sizeText(item.bytes) : ''))),
          h('form', { onSubmit: confirm },
            pending.action === 'file-keep' && h('label', null, '目标文件路径（相对于工作区）',
              h('input', { type: 'text', ref: confirmFocus, required: true, disabled: busy, value: destination,
                'aria-describedby': actionError ? id + '-action-error' : undefined,
                onChange: (event) => { setDestination(event.target.value); setActionError('') } })),
            h('div', { className: 'cleanup-actions' },
              h('button', { type: 'button', disabled: busy, onClick: dismissConfirmation }, '取消'),
              h('button', { type: 'submit', disabled: locked,
                className: pending.token ? 'cleanup-danger' : undefined }, confirmation[1])))))
    }

    function apply(ctx) {
      ctx.effect(() => ctx.betterSidebar.registerTab({
        id: 'dsh-cleanup-review',
        title: '待清理',
        description: '检查长期未聊天的会话和临时文件',
        icon: (size) => h(IconArchiveOutlineRegular, { size }),
        order: 25,
        single: true,
        component: ({ visible }) => h(CleanupReview, {
          visible,
          openSession: (sessionId) => ctx.uiWorkspace.openSession(sessionId),
          refreshSessions: () => ctx.sessions.refresh(),
        }),
      }))
    }

    const exports = { name: 'dsh-cleanup-review', inject: ['betterSidebar', 'uiWorkspace', 'sessions'], apply }
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    return exports
  },
})
