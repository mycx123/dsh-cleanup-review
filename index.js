import path from 'node:path'
import { createReview } from './review.js'
import { createTempStore } from './temp-store.js'
import { dshHomePath } from './vendor/dsh-cache-cleaner/conversations.mjs'

const ROUTE = '/api/cleanup-review/status'
const DAY = 86_400_000
const MINUTE = 60_000

function sessionServices(ctx) {
  return Object.fromEntries(['sessionController', 'sessionQuery', 'sessions', 'workspaceRegistry', 'schedule'].map(name => [name, ctx.get(name)]))
}

function registerTempTool(ctx, temp) {
  ctx.tools.register({
    name: 'managed_temp',
    description: '在当前会话的工作区内登记一次性文件。reserve 为新临时产物预留路径并返回 id 和 path，adopt 登记用户明确确认的已有临时文件，touch 在命令行或外部程序使用文件前更新最近使用时间。',
    parameters: {
      action: { type: 'string', enum: ['reserve', 'adopt', 'touch'], required: true },
      taskId: { type: 'string', description: '同一个任务使用相同的字母、数字或连字符标识' },
      name: { type: 'string', description: '新临时文件名，含扩展名' },
      source: { type: 'string', description: '已明确确认是临时产物的工作区内文件路径' },
      id: { type: 'string', description: '已登记文件的 id' },
    },
    guidance: {
      order: 'TOOL_MANAGED_TEMP',
      text: '生成只供当前任务使用的脚本、测试下载和转换中间文件时，先用 managed_temp reserve 分配每个文件的路径并使用返回的 path。reserve 会创建空文件。如果 write 要求先读取，请先 read 该路径。正式交付物、原始上传和项目源码继续放在正常位置。对已登记文件，shell 或外部程序读取、运行、修改前用 managed_temp touch，修改后再用 touch 登记最新版本。用户明确确认将某个现有文件移动到临时目录时才用 adopt，传入该文件在当前工作区内的绝对路径。',
      retirement: 'managed_temp 已停用。',
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      try {
        const session = exec?.agent?.session
        const workspace = session?.header?.cwd
        if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || typeof session.id !== 'string') {
          throw new Error('当前会话没有可用的本地工作区。')
        }
        if (args.action === 'touch') return JSON.stringify(await temp.touch({ id: args.id }))
        const shared = { workspace, sessionId: session.id, taskId: args.taskId }
        if (args.action === 'reserve') return JSON.stringify(await temp.reserve({ ...shared, name: args.name }))
        if (args.action === 'adopt') return JSON.stringify(await temp.adopt({ ...shared, source: args.source }))
        throw new Error('未知临时文件操作。')
      } catch (error) { return JSON.stringify({ error: error.message }) }
    },
  })
}

export default {
  name: 'dsh-cleanup-review',
  apply(root) {
    const dshHome = dshHomePath()
    const stateDir = path.join(dshHome, 'storages', 'cleanup-review')
    const temp = createTempStore({ stateDir })
    root.inject(['tools'], ctx => registerTempTool(ctx, temp))
    root.on('fs/observed', (target, observation) => {
      const filename = target?.displayPath
      if (observation?.kind !== 'present' || typeof filename !== 'string' || !path.isAbsolute(filename) || !filename.toLowerCase().split(/[\\/]/).includes('.dsh-tmp')) return
      void temp.touchPath(filename).catch(error => root.logger.warn('cleanup-review file activity: ' + error.message))
    })
    root.inject(['connection', 'sessionController', 'sessionQuery', 'sessions', 'workspaceRegistry', 'schedule'], ctx => {
      const review = createReview({ services: () => sessionServices(ctx), temp, dshHome })
      const responseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
      const json = (body, status = 200) => Response.json(body, { status, headers: responseHeaders })
      let lastScanAt = 0
      async function status(days) {
        const result = await review.status(days)
        lastScanAt = Date.now()
        return result
      }
      ctx.effect(() => ctx.connection.fetch.register({
        path: ROUTE,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        async fetch(request) {
          try {
            if (request.method === 'GET') {
              const days = new URL(request.url).searchParams.get('days')
              return json(await status(days === null ? undefined : Number(days)))
            }
            if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
              return json({ ok: false, error: '只接受 JSON 请求。' }, 415)
            }
            return json(await review.action(await request.json()))
          } catch (error) {
            return json({ ok: false, error: error instanceof Error ? error.message : '操作失败，请刷新重试。' }, 400)
          }
        },
      }), 'cleanup-review: owner-only route')
      ctx.effect(() => {
        const scanIfDue = () => {
          if (Date.now() - lastScanAt >= DAY) void status().catch(error => ctx.logger.warn('cleanup-review daily scan: ' + error.message))
        }
        const startup = setTimeout(scanIfDue, 3000)
        const timer = setInterval(scanIfDue, MINUTE)
        startup.unref()
        timer.unref()
        return () => { clearTimeout(startup); clearInterval(timer) }
      }, 'cleanup-review: daily candidate scan')
    })
  },
}
