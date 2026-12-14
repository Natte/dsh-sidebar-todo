// client.js ↔ lib/api.js 的接口契约：面板调的每个方法、提交的每个字段，宿主都认。
// 0.4.0 的事故是「宿主接口变了而测试全绿」；这一组从另一头钉住「客户端与宿主分发表不漂移」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createApi } from '../lib/api.js'
import { applyPatch, normalizeCreate } from '../lib/model.js'

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const source = read('client.js')

/** client.js 里作为 fetchApi / mutate 第一个参数出现的接口名（含 create/update 三元式）。 */
function calledMethods() {
  const names = new Set()
  for (const match of source.matchAll(/\bfetchApi\(\s*'([A-Za-z]+)'/g)) names.add(match[1])
  for (const match of source.matchAll(/\bmutate\(\s*'([A-Za-z]+)'/g)) names.add(match[1])
  for (const match of source.matchAll(/\bmutate\(\s*[^'"]*?'([A-Za-z]+)'\s*:\s*'([A-Za-z]+)'/g)) {
    names.add(match[1])
    names.add(match[2])
  }
  return names
}

/** 新建 / 编辑弹窗提交的 payload 字面量里的键（client.js TodoDialog.submit）。 */
function dialogPayloadKeys() {
  const start = source.indexOf('const payload = {')
  assert.ok(start !== -1, 'client.js 应存在 TodoDialog.submit 的 const payload = { … }')
  // 工作副本可能是 CRLF，闭合行按「换行 + 8 空格 + } + 换行」匹配。
  const close = /\r?\n {8}}\r?\n/.exec(source.slice(start))
  assert.ok(close, 'payload 字面量应当闭合')
  const block = source.slice(start, start + close.index)
  return [...block.matchAll(/^ {10}([A-Za-z][A-Za-z0-9]*)[,:]/gm)].map((match) => match[1])
}

/** dict 是纯数据（字符串 + 箭头函数）：切片后用 new Function 实例化，避免用正则数键漏掉同一行里的键。 */
function loadDict() {
  const start = source.indexOf('const dict = {')
  const end = source.indexOf('const ORDER', start)
  assert.ok(start !== -1 && end > start, 'client.js 应存在 const dict = { … } 与 const ORDER')
  return new Function(`${source.slice(start, end)}\nreturn dict`)()
}

test('client.js 调用的每个接口方法都在宿主的 api 分发表里', () => {
  const called = calledMethods()
  assert.deepEqual(
    [...called].sort(),
    ['categories', 'clearCategory', 'complete', 'confirm', 'create', 'list', 'noteAdd', 'noteRemove', 'noteUpdate',
      'notesList', 'occurrences', 'parse', 'remove', 'renameCategory', 'retry', 'update'],
    '面板调用的接口集合变了：请同步核对 lib/api.js 的分发表与 client.js',
  )

  // store 不会被调用，这里只取分发表的键。
  const api = createApi({}, () => null)
  const missing = [...called].filter((name) => typeof Object.getOwnPropertyDescriptor(api, name)?.value !== 'function')
  assert.deepEqual(missing, [], `面板调用了宿主没有的接口（会 404）：${missing.join('、')}`)
})

test('弹窗提交的 create / update 字段全部被宿主识别（没有会被静默丢弃的键）', () => {
  const keys = dialogPayloadKeys()
  assert.deepEqual(keys, ['title', 'note', 'dueDate', 'dueTime', 'priority', 'category', 'repeat'])

  const sample = {
    title: '标题',
    note: '备注',
    dueDate: '2026-12-20',
    dueTime: '08:15',
    priority: 'low',
    category: '分类',
    repeat: { freq: 'daily' },
  }
  // 宿主会把 repeat 规范成 { freq, interval: 1, until: null }。
  const expected = { ...sample, repeat: { freq: 'daily', interval: 1, until: null } }
  const created = normalizeCreate({ ...sample })
  const patched = applyPatch(normalizeCreate({ title: '旧' }), { ...sample })
  for (const key of keys) {
    assert.deepEqual(created[key], expected[key], `create 不认 ${key}`)
    assert.deepEqual(patched[key], expected[key], `update 的 patch 会丢掉 ${key}`)
  }
})

test('词典 zh / en 键集合一致，面板用到的 t(\'key\') 在两种语言里都有', () => {
  const dict = loadDict()
  const onlyZh = Object.keys(dict.zh).filter((key) => !Object.hasOwn(dict.en, key))
  const onlyEn = Object.keys(dict.en).filter((key) => !Object.hasOwn(dict.zh, key))
  assert.deepEqual(onlyZh, [], `dict.en 缺少：${onlyZh.join('、')}`)
  assert.deepEqual(onlyEn, [], `dict.zh 缺少：${onlyEn.join('、')}`)

  const used = new Set([...source.matchAll(/\bt\(\s*'([A-Za-z][A-Za-z0-9]*)'\s*\)/g)].map((match) => match[1]))
  assert.ok(used.size > 50, '面板应当用到大量文案键')
  const missing = [...used].filter((key) => !Object.hasOwn(dict.zh, key) || !Object.hasOwn(dict.en, key))
  assert.deepEqual(missing, [], `面板用到的文案键在词典里缺失（会显示键名或退回中文）：${missing.join('、')}`)
})
