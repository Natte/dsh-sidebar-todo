// 0.4.2：日期/时间取值校验。格式对但取值非法的输入必须被拒绝（25:00、2026-02-30），
// 同时既有脏数据里「没改动的」日期/时间不阻塞其它字段的编辑保存。
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createStore } from '../lib/store.js'
import { createApi } from '../lib/api.js'
import { createTool } from '../lib/tool.js'
import { applyPatch, normalizeCreate, isRealDay } from '../lib/model.js'
import { normalizeRepeat } from '../lib/repeat.js'
import { validateIntent } from '../lib/automation.js'
import { tempDir } from './tmp.js'

async function makeApi() {
  const dir = await tempDir('todo-validate-')
  const store = createStore({ file: join(dir, 'todos.json') })
  await store.load()
  return { api: createApi(store), store }
}

const invalid = (fn) => assert.rejects(fn, (err) => err.code === 'invalid-input')

test('isRealDay：只接受真实存在的日历日', () => {
  for (const value of ['2026-12-14', '2026-01-01', '2026-12-31', '2024-02-29']) {
    assert.equal(isRealDay(value), true, String(value))
  }
  for (const value of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-04-31', '2023-02-29', '2026-1-1', '2026-12-32', '', 'abc', null, 20261214]) {
    assert.equal(isRealDay(value), false, String(value))
  }
})

test('create：非法时间 / 非法日期 / 非法 until 被拒绝且不落库，边界值通过', async () => {
  const { api, store } = await makeApi()
  try {
    for (const payload of [
      { title: 't', dueTime: '25:00' },
      { title: 't', dueTime: '9:00' },
      { title: 't', dueTime: '12:60' },
      { title: 't', dueTime: '24:00' },
      { title: 't', dueDate: '2026-02-30' },
      { title: 't', dueDate: '2026-13-01' },
      { title: 't', repeat: { freq: 'daily', until: '2026-02-30' } },
    ]) {
      await invalid(() => api.create(payload))
    }
    assert.equal((await api.list({})).items.length, 0, '非法输入不应落库')

    const ok = await api.create({ title: '边界', dueDate: '2024-02-29', dueTime: '23:59' })
    assert.equal(ok.dueDate, '2024-02-29')
    assert.equal(ok.dueTime, '23:59')
    const midnight = await api.create({ title: '午夜', dueTime: '00:00' })
    assert.equal(midnight.dueTime, '00:00')
  } finally {
    await store.close()
  }
})

test('update：把日期 / 时间 / until 改成非法值被拒绝，且不落库', async () => {
  const { api, store } = await makeApi()
  try {
    const created = await api.create({ title: 'x', dueDate: '2026-12-20', dueTime: '09:00' })
    for (const patch of [
      { dueTime: '25:00' },
      { dueDate: '2026-02-30' },
      { repeat: { freq: 'weekly', weekdays: [1], until: '2026-02-30' } },
    ]) {
      await invalid(() => api.update({ id: created.id, patch }))
    }
    const listed = (await api.list({})).items[0]
    assert.equal(listed.dueDate, '2026-12-20')
    assert.equal(listed.dueTime, '09:00')
    assert.equal(listed.repeat, null)
  } finally {
    await store.close()
  }
})

test('update：既有脏数据里未改动的日期 / 时间不阻塞其它字段保存', async () => {
  const dir = await tempDir('todo-dirty-')
  const file = join(dir, 'todos.json')
  await writeFile(file, JSON.stringify({
    version: 1,
    todos: [{
      id: 't_dirty', title: '脏数据', note: '', priority: null, category: null,
      dueDate: '2026-02-30', dueTime: '25:00', done: false, repeat: null, completions: {},
      doneAt: null, doneBy: null, verifiedAt: null,
      createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
    }],
    notes: [],
  }, null, 2), 'utf8')
  const store = createStore({ file })
  await store.load()
  try {
    const api = createApi(store)
    // 面板编辑会把没动过的 dueDate / dueTime 原样回传：等同保留，不应报错。
    const updated = await api.update({
      id: 't_dirty',
      patch: { title: '改个名', dueDate: '2026-02-30', dueTime: '25:00' },
    })
    assert.equal(updated.title, '改个名')
    assert.equal(updated.dueDate, '2026-02-30')
    assert.equal(updated.dueTime, '25:00')
    // 真要改成另一个非法值，仍然拒绝。
    await invalid(() => api.update({ id: 't_dirty', patch: { dueTime: '26:00' } }))
  } finally {
    await store.close()
  }
})

test('normalizeRepeat / validateIntent：非法 until 与非法 automation.time 被拒绝', () => {
  assert.throws(() => normalizeRepeat({ freq: 'daily', until: '2026-02-30' }), /真实存在/)
  assert.equal(normalizeRepeat({ freq: 'daily', until: '2026-12-31' }).until, '2026-12-31')
  const todo = { dueDate: '2026-12-15', dueTime: '10:00' }
  assert.throws(() => validateIntent({ enabled: true, time: '25:00' }, todo), (err) => err.code === 'invalid-input')
  assert.doesNotThrow(() => validateIntent({ enabled: true, time: '00:00' }, todo))
})

test('工具 schema：dueDate / dueTime / repeat.until / automation.time 带 pattern', () => {
  const tool = createTool({}, Promise.resolve())
  const props = tool.parameters.properties
  assert.match(props.dueDate.pattern, /\\d\{4\}/)
  assert.match(props.dueTime.pattern, /2\[0-3\]/)
  assert.match(props.repeat.properties.until.pattern, /\\d\{4\}/)
  assert.match(props.automation.properties.time.pattern, /2\[0-3\]/)
})

test('applyPatch：未提供 dueDate / dueTime 时不动原值', () => {
  const todo = normalizeCreate({ title: 't', dueDate: '2026-12-20', dueTime: '09:00' })
  const next = applyPatch(todo, { title: 'u' })
  assert.equal(next.dueDate, '2026-12-20')
  assert.equal(next.dueTime, '09:00')
})
