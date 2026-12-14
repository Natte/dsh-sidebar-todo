/** Host half of the todo bundle: data file, HTTP route, agent tool. */

import { createStore, resolveDataFile } from './lib/store.js'
import { createApi } from './lib/api.js'
import { createTool, createNoteTool } from './lib/tool.js'
import { createAutomationGateway } from './lib/automation.js'

export const inject = ['webServer', 'connection', 'tools']

const PREFIX = '/todo/api/'
const STATUS = { 'invalid-input': 400, 'not-found': 404, 'io-error': 500, 'automation-unavailable': 400 }

function writeJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
}

export function apply(ctx, config = {}) {
  // config.dataPath: 可选，覆盖默认数据文件（默认 %DSH_PROFILE_DIR%/data/dsh-todolist/todos.json）。
  // config.staleDays: 超过多少天未完成的待办算「积压」，默认 7 天。
  const store = createStore({
    file: resolveDataFile(config.dataPath),
    staleDays: Number.isInteger(config.staleDays) ? config.staleDays : 7,
  })
  const ready = store.load()
  void ready.catch(() => {}) // 不让 load 失败变成未处理拒绝；错误仍由 await ready 的调用方拿到
  // §八：静态 inject 必须保持 ['webServer', 'connection', 'tools'] —— 不得把 'schedule' 加进静态
  // inject（否则 CLI profile 下整个插件失活）。改用 ctx.inject(['schedule'], cb) 软注入建立
  // automation 网关；宿主无 schedule 时回调不触发，gateway 保持 null（§六 降级）。
  let gateway = null
  if (typeof ctx.inject === 'function') {
    ctx.inject(['schedule'], (c) => {
      // 旧宿主（≤0.2.2-alpha.2）也挂了 schedule 服务，但没有统一的 view/edit 管理 API。
      // 能力探测按方法形状判断，避免把「自动化不可用」误报成可用。
      const schedule = c.schedule
      const usable = schedule !== null && typeof schedule === 'object' &&
        typeof schedule.create === 'function' && typeof schedule.view === 'function' && typeof schedule.edit === 'function'
      gateway = usable ? createAutomationGateway(schedule) : null
    })
  }
  const api = createApi(store, () => gateway)

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/todo/api',
    handler: async (req, res) => {
      // 新版宿主已移除 connection.requestRejection（改用 admit），而且 WebServer 路由默认
      // auth: 'required'，宿主在进 handler 之前就完成了准入；只有老宿主才需要在这里再围一次栏。
      if (typeof ctx.connection.requestRejection === 'function' && ctx.connection.requestRejection(req) !== undefined) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: '只支持 POST' } })
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      const method = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) : ''
      if (method === '' || method.includes('/') || !Object.hasOwn(api, method)) {
        writeJson(res, 404, { ok: false, error: { code: 'not-found', message: '未知接口' } })
        return
      }
      try {
        await ready
        const body = await readJson(req)
        const result = await api[method](body)
        if (method === 'list') result.capabilities = { automation: gateway !== null } // §五 能力探测
        writeJson(res, 200, { ok: true, result })
      } catch (err) {
        const code = err?.code ?? 'internal'
        writeJson(res, STATUS[code] ?? 500, {
          ok: false,
          error: { code, message: err?.message ?? '待办操作失败' },
        })
      }
    },
  }), 'dsh-sidebar-todo: http')

  ctx.effect(() => ctx.tools.register(createTool(api, ready)), 'dsh-sidebar-todo: tool')

  ctx.effect(() => ctx.tools.register(createNoteTool(api, ready)), 'dsh-sidebar-todo: note-tool')

  ctx.effect(() => () => { void store.close() }, 'dsh-sidebar-todo: store')
}
