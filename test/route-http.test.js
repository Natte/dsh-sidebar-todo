// 真实 Node HTTP 传输层上的路由集成测试。
// test/route.test.js 用 fake req/res 直接驱动 handler，覆盖不到 chunk 分片、超长 body、并发与连接复用；
// 这里起一个 node:http 服务，按宿主 webServer 的前缀匹配规则（pathname === path 或以 path + '/' 开头）
// 把请求交给 index.js 注册的 handler，再用 fetch / http.request 发真实请求。
import test from 'node:test'
import assert from 'node:assert/strict'
import { Agent, createServer, request as httpRequest } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { dateKey, shiftKey } from '../lib/bucket.js'
import { hostTimeZone } from '../lib/automation.js'

/**
 * 起一个挂载插件路由的真实 HTTP 服务。
 * @param {{ connection?: object, inject?: Function, dir?: string }} [options]
 *   connection：宿主 ctx.connection 的形态（老宿主带 requestRejection，新宿主只有 admit）；
 *   inject：宿主 ctx.inject（用来注入 fake schedule）；dir：复用已有数据目录（测持久化）。
 */
async function startApp({ connection = {}, inject, dir } = {}) {
  const root = dir ?? await mkdtemp(join(tmpdir(), 'todo-http-'))
  const dataPath = join(root, 'todos.json')
  const disposers = []
  const errors = []
  let route = null
  const ctx = {
    effect(fn) {
      const dispose = fn()
      disposers.push(() => (typeof dispose === 'function' ? dispose() : undefined))
    },
    webServer: {
      register(registered) {
        route = registered
        return () => { route = null }
      },
    },
    connection,
    tools: { register: () => () => {} },
  }
  if (inject !== undefined) ctx.inject = inject
  apply(ctx, { dataPath })

  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (route === null || (pathname !== route.path && !pathname.startsWith(`${route.path}/`))) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    // handler 是 async：拒绝不能变成未处理拒绝，这里统一收口并记录。
    Promise.resolve(route.handler(req, res)).catch((err) => {
      errors.push(err)
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('handler rejected')
      } else {
        res.destroy()
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    base,
    dataPath,
    root,
    errors,
    async close() {
      for (const dispose of disposers.reverse()) await dispose()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      if (dir === undefined) await rm(root, { recursive: true, force: true })
    },
  }
}

/** POST 一个 JSON 载荷，返回状态码、响应头与解析后的响应体。 */
async function post(app, method, payload, init = {}) {
  const res = await fetch(`${app.base}/todo/api/${method}`, {
    method: init.method ?? 'POST',
    headers: init.headers ?? { 'content-type': 'application/json' },
    body: init.raw !== undefined ? init.raw : (payload === undefined ? undefined : JSON.stringify(payload)),
  })
  const text = await res.text()
  let json = null
  try { json = text === '' ? null : JSON.parse(text) } catch { /* 非 JSON 响应保持 null */ }
  return { status: res.status, headers: res.headers, text, json }
}

/** 用 Transfer-Encoding: chunked 分片发送请求体（每片之间让出事件循环，确保服务端收到多块）。 */
async function chunkedPost(app, method, chunks) {
  const url = new URL(`/todo/api/${method}`, app.base)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(body) }))
    })
    req.on('error', reject)
    void (async () => {
      for (const chunk of chunks) {
        req.write(chunk)
        await new Promise((tick) => setTimeout(tick, 5))
      }
      req.end()
    })().catch(reject)
  })
}

/** 内存版宿主 schedule 服务：只实现插件网关用到的 create / view / edit。 */
function fakeSchedule() {
  const calls = []
  const tasks = new Map()
  let seq = 0
  const flatten = (timing) => {
    if (timing.kind === 'daily') return { kind: 'daily', time: timing.daily.time, timeZone: timing.daily.time_zone }
    if (timing.kind === 'weekly') return { kind: 'weekly', time: timing.weekly.time, timeZone: timing.weekly.time_zone, weekdays: timing.weekly.weekdays }
    if (timing.kind === 'cron') return { kind: 'cron', expression: timing.cron.expression, timeZone: timing.cron.time_zone }
    return { kind: 'at', at: timing.at }
  }
  return {
    calls,
    tasks,
    async create(input) {
      calls.push(['create', input])
      const task = { id: `sch_${++seq}`, ...flatten(input.timing), title: input.title, prompt: input.prompt, updatedAt: new Date().toISOString() }
      tasks.set(task.id, task)
      return task
    },
    async view({ id }) {
      calls.push(['view', id])
      return tasks.get(id) ?? { id, code: 'schedule_not_found' }
    },
    async edit(request) {
      calls.push(['edit', request])
      const task = tasks.get(request.id)
      if (task === undefined) return { id: request.id, code: 'schedule_not_found' }
      if (request.action === 'delete') {
        tasks.delete(request.id)
        return { id: request.id, deleted: true }
      }
      const next = { ...task, ...flatten(request.patch.timing), title: request.patch.title, prompt: request.patch.prompt, updatedAt: new Date().toISOString() }
      tasks.set(request.id, next)
      return next
    },
  }
}

const today = () => dateKey(new Date())

// ------------------------------------------------------------------ 围栏形态

test('新宿主形态（connection 只有 admit）：list 返回 200 与 JSON 响应头', async (t) => {
  const app = await startApp({ connection: { admit: () => ({ peer: {} }) } })
  t.after(() => app.close())

  const res = await post(app, 'list', {})
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)
  assert.deepEqual(res.json.result.items, [])
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.deepEqual(app.errors, [])
})

test('老宿主形态：requestRejection 放行 → 200；拒绝 → 403 且接口不执行', async (t) => {
  let reject = false
  const seen = []
  const app = await startApp({
    connection: {
      requestRejection(req) {
        seen.push(req.method)
        return reject ? 401 : undefined
      },
    },
  })
  t.after(() => app.close())

  const allowed = await post(app, 'list', {})
  assert.equal(allowed.status, 200)
  assert.equal(allowed.json.ok, true)

  reject = true
  const denied = await post(app, 'create', { title: '不该被创建' })
  assert.equal(denied.status, 403)
  assert.equal(denied.json.ok, false)
  assert.equal(denied.json.error.code, 'forbidden')
  assert.deepEqual(seen, ['POST', 'POST'])
  // 接口没被执行：数据文件从未被写过。
  await assert.rejects(() => stat(app.dataPath), (err) => err.code === 'ENOENT')
  assert.deepEqual(app.errors, [])
})

// ------------------------------------------------------------------ client.js 形状的全链路

test('client.js 形状的载荷：create → list → update → complete → confirm → remove 全链路', async (t) => {
  const app = await startApp()
  t.after(() => app.close())
  const day = today()

  // 新建弹窗提交的 body（client.js TodoDialog.submit）：没填的字段是 null。
  const created = await post(app, 'create', {
    title: '  交周报  ',
    note: '附上截图',
    dueDate: day,
    dueTime: '18:30',
    priority: 'high',
    category: '工作',
    repeat: null,
  })
  assert.equal(created.status, 200)
  const item = created.json.result
  assert.match(item.id, /^t_/)
  assert.equal(item.title, '交周报')
  assert.equal(item.note, '附上截图')
  assert.equal(item.dueDate, day)
  assert.equal(item.dueTime, '18:30')
  assert.equal(item.priority, 'high')
  assert.equal(item.category, '工作')
  assert.equal(item.repeat, null)
  assert.equal(item.done, false)
  assert.equal(item.bucket, 'today')

  // 面板 reload 读的字段（client.js reload）：items / summary / notices / staleDays / capabilities。
  const listed = await post(app, 'list', {})
  assert.equal(listed.status, 200)
  const result = listed.json.result
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].id, item.id)
  assert.equal(result.items[0].isRepeating, false)
  assert.equal(result.items[0].bucket, 'today')
  assert.equal(result.summary.today, 1)
  assert.deepEqual(result.notices, [])
  assert.equal(result.staleDays, 7)
  assert.deepEqual(result.capabilities, { automation: false })

  // 编辑弹窗提交的 body：{ id, patch }，patch 里没填的字段是 null（清空）。
  const updated = await post(app, 'update', {
    id: item.id,
    patch: { title: '交月报', note: '', dueDate: null, dueTime: null, priority: null, category: null, repeat: null },
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.json.result.title, '交月报')
  assert.equal(updated.json.result.note, '')
  assert.equal(updated.json.result.dueDate, null)
  assert.equal(updated.json.result.dueTime, null)
  assert.equal(updated.json.result.priority, null)
  assert.equal(updated.json.result.category, null)
  assert.equal(updated.json.result.bucket, 'unplanned')

  // 勾选（面板不带 by → user）；agent 勾选（工具带 by: 'agent'）需要 confirm。
  const done = await post(app, 'complete', { id: item.id, done: true })
  assert.equal(done.status, 200)
  assert.equal(done.json.result.done, true)
  assert.equal(done.json.result.doneBy, 'user')
  assert.ok(done.json.result.verifiedAt)

  const undone = await post(app, 'complete', { id: item.id, done: false })
  assert.equal(undone.status, 200)
  assert.equal(undone.json.result.done, false)

  const byAgent = await post(app, 'complete', { id: item.id, done: true, by: 'agent' })
  assert.equal(byAgent.status, 200)
  assert.equal(byAgent.json.result.doneBy, 'agent')
  assert.equal(byAgent.json.result.verifiedAt, null)

  const confirmed = await post(app, 'confirm', { id: item.id })
  assert.equal(confirmed.status, 200)
  assert.ok(confirmed.json.result.verifiedAt)

  const removed = await post(app, 'remove', { id: item.id })
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.json.result, { id: item.id })
  assert.deepEqual((await post(app, 'list', {})).json.result.items, [])
  assert.deepEqual(app.errors, [])
})

test('循环任务：occurrences 展开与 complete 带 date', async (t) => {
  const app = await startApp()
  t.after(() => app.close())
  const day = today()

  const created = await post(app, 'create', {
    title: '每日站会',
    dueDate: day,
    repeat: { freq: 'daily' },
  })
  assert.equal(created.status, 200)
  const id = created.json.result.id

  const listed = await post(app, 'list', {})
  const row = listed.json.result.items[0]
  assert.equal(row.isRepeating, true)
  assert.equal(row.dueDate, day)
  assert.equal(row.nextDue, day)

  // 日历 / 当天清单读的 occurrences：{ todoId, date, title, priority, category, done, repeat }。
  const occ = await post(app, 'occurrences', { from: day, to: shiftKey(day, 2) })
  assert.equal(occ.status, 200)
  assert.deepEqual(occ.json.result.items.map((o) => o.date), [day, shiftKey(day, 1), shiftKey(day, 2)])
  assert.deepEqual(Object.keys(occ.json.result.items[0]).sort(), ['category', 'date', 'done', 'priority', 'repeat', 'title', 'todoId'])
  assert.equal(occ.json.result.items[0].done, false)

  const completed = await post(app, 'complete', { id, done: true, date: day })
  assert.equal(completed.status, 200)
  assert.ok(completed.json.result.completions[day])

  // 本周期已完成 → 列表整行收起；occurrences 里当天为 done。
  const after = await post(app, 'list', {})
  assert.deepEqual(after.json.result.items, [])
  const occAfter = await post(app, 'occurrences', { from: day, to: shiftKey(day, 2) })
  assert.equal(occAfter.json.result.items[0].done, true)
  assert.equal(occAfter.json.result.items[1].done, false)

  // 不是发生日 → 400；撤销完成回到列表。
  const wrongDay = await post(app, 'complete', { id, done: true, date: '2026-02-30' })
  assert.equal(wrongDay.status, 400)
  assert.equal(wrongDay.json.error.code, 'invalid-input')
  const undone = await post(app, 'complete', { id, done: false, date: day })
  assert.equal(undone.status, 200)
  assert.equal((await post(app, 'list', {})).json.result.items.length, 1)
  assert.deepEqual(app.errors, [])
})

test('分类、便签、parse、retry 分发', async (t) => {
  const app = await startApp()
  t.after(() => app.close())

  await post(app, 'create', { title: 'A', category: '工作' })
  await post(app, 'create', { title: 'B', category: '工作' })
  const categories = await post(app, 'categories', {})
  assert.equal(categories.status, 200)
  assert.deepEqual(categories.json.result.items, [{ name: '工作', count: 2 }])

  const renamed = await post(app, 'renameCategory', { from: '工作', to: '事业' })
  assert.equal(renamed.status, 200)
  assert.deepEqual(renamed.json.result, { moved: 2, name: '事业' })
  const cleared = await post(app, 'clearCategory', { name: '事业' })
  assert.equal(cleared.status, 200)
  assert.deepEqual(cleared.json.result, { cleared: 2 })
  assert.deepEqual((await post(app, 'categories', {})).json.result.items, [])

  const added = await post(app, 'noteAdd', { text: '  周五带门禁卡  ' })
  assert.equal(added.status, 200)
  assert.match(added.json.result.id, /^n_/)
  assert.equal(added.json.result.text, '周五带门禁卡')
  const notes = await post(app, 'notesList', {})
  assert.equal(notes.status, 200)
  assert.deepEqual(notes.json.result.items.map((n) => n.text), ['周五带门禁卡'])
  const edited = await post(app, 'noteUpdate', { id: added.json.result.id, text: '周四带门禁卡' })
  assert.equal(edited.status, 200)
  assert.equal(edited.json.result.text, '周四带门禁卡')
  const noteRemoved = await post(app, 'noteRemove', { id: added.json.result.id })
  assert.equal(noteRemoved.status, 200)
  assert.deepEqual(noteRemoved.json.result, { id: added.json.result.id })
  assert.deepEqual((await post(app, 'notesList', {})).json.result.items, [])

  const parsed = await post(app, 'parse', { text: '明天下午3点 交周报 #工作 p1' })
  assert.equal(parsed.status, 200)
  assert.equal(parsed.json.result.title, '交周报')
  assert.equal(parsed.json.result.dueDate, shiftKey(today(), 1))
  assert.equal(parsed.json.result.dueTime, '15:00')
  assert.equal(parsed.json.result.category, '工作')
  assert.equal(parsed.json.result.priority, 'high')
  // parse 只解析不落库。
  assert.equal((await post(app, 'list', {})).json.result.items.length, 2)

  const retried = await post(app, 'retry', {})
  assert.equal(retried.status, 200)
  assert.deepEqual(retried.json.result, { ok: true })
  assert.deepEqual(app.errors, [])
})

// ------------------------------------------------------------------ 方法、路径与错误映射

test('方法与路径：405 / 404（含原型链名与编码路径），前缀之外不归插件', async (t) => {
  const app = await startApp()
  t.after(() => app.close())

  const get = await post(app, 'list', undefined, { method: 'GET' })
  assert.equal(get.status, 405)
  assert.equal(get.json.error.code, 'method')

  for (const path of [
    '/todo/api/nope',
    '/todo/api/',
    '/todo/api/a/b',
    '/todo/api/constructor',
    '/todo/api/toString',
    '/todo/api/__proto__',
    '/todo/api/list%2Fcreate',
    '/todo/api',
  ]) {
    const res = await fetch(`${app.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(res.status, 404, path)
    const body = await res.json()
    assert.equal(body.ok, false, path)
    assert.equal(body.error.code, 'not-found', path)
  }

  // 前缀之外由宿主自己的 404 处理，插件 handler 不会被调用。
  const outside = await fetch(`${app.base}/todo/list`, { method: 'POST', body: '{}' })
  assert.equal(outside.status, 404)
  assert.equal(outside.headers.get('content-type'), 'text/plain')
  // 路径穿越：宿主按 URL 规范把 %2e%2e 归一成 /todo/list，同样到不了插件。
  const traversal = await fetch(`${app.base}/todo/api/%2e%2e/list`, { method: 'POST', body: '{}' })
  assert.equal(traversal.status, 404)
  assert.equal(traversal.headers.get('content-type'), 'text/plain')
  assert.deepEqual(app.errors, [])
})

test('错误映射：400 invalid-input / 404 not-found / 500 io-error + write-error 通知', async (t) => {
  const app = await startApp()
  t.after(() => app.close())

  const invalid = [
    { title: '   ' },
    { title: 'x', priority: 'urgent' },
    { title: 'x', dueDate: '2026/12/14' },
    { title: 'x'.repeat(201) },
    { title: 'x', note: 'n'.repeat(2001) },
    { title: 'x', category: 'c'.repeat(25) },
    { title: 'x', repeat: { freq: 'yearly' } },
    { title: 'x', repeat: { freq: 'weekly', weekdays: [] } },
  ]
  for (const payload of invalid) {
    const res = await post(app, 'create', payload)
    assert.equal(res.status, 400, JSON.stringify(payload).slice(0, 60))
    assert.equal(res.json.error.code, 'invalid-input')
  }
  // 非对象 body：list / create 都按 invalid-input 拒绝。
  for (const raw of ['null', '"abc"', '[]', '42']) {
    const listed = await post(app, 'list', undefined, { raw })
    assert.equal(listed.status, 400, raw)
    const created = await post(app, 'create', undefined, { raw })
    assert.equal(created.status, 400, raw)
  }
  assert.deepEqual((await post(app, 'list', {})).json.result.items, [])

  for (const [method, payload] of [
    ['update', { id: 'ghost', title: 'x' }],
    ['complete', { id: 'ghost' }],
    ['confirm', { id: 'ghost' }],
    ['remove', { id: 'ghost' }],
    ['noteUpdate', { id: 'n_ghost', text: 'x' }],
    ['noteRemove', { id: 'n_ghost' }],
  ]) {
    const res = await post(app, method, payload)
    assert.equal(res.status, 404, method)
    assert.equal(res.json.error.code, 'not-found', method)
  }

  // 写盘失败：把原子写的临时文件路径占成目录。
  await mkdir(`${app.dataPath}.tmp`)
  const failed = await post(app, 'create', { title: '写不进去' })
  assert.equal(failed.status, 500)
  assert.equal(failed.json.error.code, 'io-error')
  const listed = await post(app, 'list', {})
  assert.equal(listed.status, 200)
  assert.ok(listed.json.result.notices.includes('write-error'))
  assert.deepEqual(app.errors, [])
})

// ------------------------------------------------------------------ 传输层边界

test('传输层：chunked 分片、空 body、非法 JSON、1MB body、无 content-type', async (t) => {
  const app = await startApp()
  t.after(() => app.close())

  const body = JSON.stringify({ title: '分片', note: 'x'.repeat(1800), category: '分片测试' })
  const chunks = [body.slice(0, 10), body.slice(10, 1500), body.slice(1500)]
  const chunked = await chunkedPost(app, 'create', chunks)
  assert.equal(chunked.status, 200)
  assert.equal(chunked.json.result.title, '分片')
  assert.equal(chunked.json.result.note.length, 1800)
  assert.equal(chunked.headers['transfer-encoding'], 'chunked')

  const empty = await post(app, 'list', undefined, { raw: '' })
  assert.equal(empty.status, 200)
  assert.equal(empty.json.ok, true)

  const notJson = await post(app, 'list', undefined, { raw: 'not json at all' })
  assert.equal(notJson.status, 200)
  assert.equal(notJson.json.ok, true)

  const huge = await post(app, 'create', { title: '大包', padding: 'p'.repeat(1024 * 1024) })
  assert.equal(huge.status, 200)
  assert.equal(huge.json.result.title, '大包')

  const noType = await post(app, 'list', {}, { headers: {} })
  assert.equal(noType.status, 200)

  const all = await post(app, 'list', {})
  // 同优先级、未排期：按创建时间新的在前。
  assert.deepEqual(all.json.result.items.map((item) => item.title), ['大包', '分片'])
  assert.deepEqual(app.errors, [])
})

test('并发 25 个 create：全部成功、无丢失', async (t) => {
  const app = await startApp()
  t.after(() => app.close())

  const results = await Promise.all(
    Array.from({ length: 25 }, (_, i) => post(app, 'create', { title: `并发 ${i}`, category: '并发' })),
  )
  assert.deepEqual(results.map((res) => res.status), Array(25).fill(200))
  const ids = new Set(results.map((res) => res.json.result.id))
  assert.equal(ids.size, 25)

  const listed = await post(app, 'list', { category: '并发' })
  assert.equal(listed.json.result.items.length, 25)
  const onDisk = JSON.parse(await readFile(app.dataPath, 'utf8'))
  assert.equal(onDisk.todos.length, 25)
  assert.deepEqual(app.errors, [])
})

test('keep-alive：同一连接连续请求都正常结束', async (t) => {
  const app = await startApp()
  t.after(() => app.close())
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  t.after(() => agent.destroy())

  const call = (method, payload) => new Promise((resolve, reject) => {
    const url = new URL(`/todo/api/${method}`, app.base)
    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      agent,
      headers: { 'content-type': 'application/json' },
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(payload))
  })

  const first = await call('create', { title: '复用连接' })
  assert.equal(first.status, 200)
  const second = await call('list', {})
  assert.equal(second.status, 200)
  assert.deepEqual(second.json.result.items.map((item) => item.title), ['复用连接'])
  assert.equal(agent.freeSockets[Object.keys(agent.freeSockets)[0]].length, 1)
  assert.deepEqual(app.errors, [])
})

test('持久化：落盘结构正确，重启后数据仍在', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'todo-http-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const first = await startApp({ dir })

  const created = await post(first, 'create', { title: '落盘', category: '工作', dueDate: today() })
  await post(first, 'noteAdd', { text: '便签' })
  await first.close()

  const onDisk = JSON.parse(await readFile(join(dir, 'todos.json'), 'utf8'))
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.todos.length, 1)
  assert.equal(onDisk.todos[0].id, created.json.result.id)
  assert.equal(onDisk.notes.length, 1)
  assert.equal(onDisk.automationOrphans, undefined)

  const second = await startApp({ dir })
  t.after(() => second.close())
  const listed = await post(second, 'list', {})
  assert.equal(listed.json.result.items[0].title, '落盘')
  assert.deepEqual((await post(second, 'notesList', {})).json.result.items.map((n) => n.text), ['便签'])
  assert.deepEqual(second.errors, [])
})

// ------------------------------------------------------------------ 自动化接线

test('自动化接线：ctx.inject([\'schedule\']) 建立网关，capabilities 与同步 / 关闭走真实 HTTP', async (t) => {
  const schedule = fakeSchedule()
  const injected = []
  const app = await startApp({
    inject(keys, callback) {
      injected.push(keys)
      callback({ schedule })
    },
  })
  t.after(() => app.close())
  const tomorrow = shiftKey(today(), 1)

  assert.deepEqual(injected, [['schedule']])
  assert.deepEqual((await post(app, 'list', {})).json.result.capabilities, { automation: true })

  const created = await post(app, 'create', {
    title: '同步',
    dueDate: tomorrow,
    dueTime: '10:00',
    automation: { enabled: true, time: '10:00' },
  })
  assert.equal(created.status, 200)
  assert.equal(created.json.result.automation.status, 'ok')
  assert.equal(created.json.result.automation.taskId, 'sch_1')
  assert.equal(created.json.result.automation.time, '10:00')
  assert.equal(schedule.calls[0][0], 'create')
  assert.deepEqual(schedule.calls[0][1].timing, {
    kind: 'at',
    at: { date: tomorrow, time: '10:00:00', time_zone: hostTimeZone() },
  })
  assert.match(schedule.calls[0][1].prompt, /todoId=/)

  // 改提醒时间 → 宿主任务跟着改。
  const id = created.json.result.id
  const updated = await post(app, 'update', {
    id,
    patch: { dueTime: '11:30' },
    automation: { enabled: true, time: '11:30' },
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.json.result.automation.status, 'ok')
  assert.equal(schedule.tasks.get('sch_1').at.time, '11:30:00')

  // 关闭开关 → 宿主任务删除、记录清空。
  const disabled = await post(app, 'update', { id, patch: {}, automation: { enabled: false } })
  assert.equal(disabled.status, 200)
  assert.equal(disabled.json.result.automation, undefined)
  assert.equal(schedule.tasks.size, 0)
  assert.equal((await post(app, 'list', {})).json.result.items[0].automation, undefined)

  // 周循环 + until → weekly timing，until 不映射 → partial。
  const weekly = await post(app, 'create', {
    title: '周会',
    dueDate: tomorrow,
    repeat: { freq: 'weekly', weekdays: [1, 3, 5], until: shiftKey(tomorrow, 30) },
    automation: { enabled: true, time: '09:15' },
  })
  assert.equal(weekly.status, 200)
  assert.equal(weekly.json.result.automation.status, 'partial')
  assert.deepEqual(schedule.calls.at(-1)[1].timing, {
    kind: 'weekly',
    weekly: { time: '09:15:00', time_zone: hostTimeZone(), weekdays: [1, 3, 5] },
  })

  // 删除带同步的待办 → 宿主任务一并删除。
  const removed = await post(app, 'remove', { id: weekly.json.result.id })
  assert.equal(removed.status, 200)
  assert.equal(schedule.tasks.size, 0)
  assert.deepEqual(app.errors, [])
})

test('无 schedule 服务时带 automation 的 create / update：400 automation-unavailable，但待办本体已保存', async (t) => {
  const app = await startApp()
  t.after(() => app.close())
  const tomorrow = shiftKey(today(), 1)

  assert.deepEqual((await post(app, 'list', {})).json.result.capabilities, { automation: false })

  const created = await post(app, 'create', {
    title: '降级',
    dueDate: tomorrow,
    dueTime: '10:00',
    automation: { enabled: true, time: '10:00' },
  })
  assert.equal(created.status, 400)
  assert.equal(created.json.error.code, 'automation-unavailable')
  const items = (await post(app, 'list', {})).json.result.items
  assert.deepEqual(items.map((item) => item.title), ['降级'])
  assert.equal(items[0].automation, undefined)

  const updated = await post(app, 'update', {
    id: items[0].id,
    patch: { title: '降级（已改）' },
    automation: { enabled: true, time: '10:00' },
  })
  assert.equal(updated.status, 400)
  assert.equal(updated.json.error.code, 'automation-unavailable')
  assert.deepEqual((await post(app, 'list', {})).json.result.items.map((item) => item.title), ['降级（已改）'])
  assert.deepEqual(app.errors, [])
})

test('旧宿主形态：schedule 服务缺少 view/edit 时按不可用降级，不误报 capabilities', async (t) => {
  // 0.2.1-rc.x / 0.2.2-alpha.2 的 schedule 只有旧的 create/update/delete，没有统一的 view/edit。
  const legacy = { async create() { throw new Error('legacy schedule') }, async update() {}, async delete() {} }
  const app = await startApp({ inject(keys, callback) { callback({ schedule: legacy }) } })
  t.after(() => app.close())
  const tomorrow = shiftKey(today(), 1)

  assert.deepEqual((await post(app, 'list', {})).json.result.capabilities, { automation: false })
  const created = await post(app, 'create', {
    title: '旧宿主降级',
    dueDate: tomorrow,
    dueTime: '10:00',
    automation: { enabled: true, time: '10:00' },
  })
  assert.equal(created.status, 400)
  assert.equal(created.json.error.code, 'automation-unavailable')
  assert.deepEqual((await post(app, 'list', {})).json.result.items.map((item) => item.title), ['旧宿主降级'])
  assert.deepEqual(app.errors, [])
})
