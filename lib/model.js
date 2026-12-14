/** Record validation and normalization for todo entries. */

import { normalizeRepeat } from './repeat.js'
import { dateKey } from './bucket.js'

export class TodoError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TodoError'
    this.code = code
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
// 00:00–23:59；格式对但取值非法的（25:00、9:99）一律拒绝，避免静默映射成 00:00 的定时任务。
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const PRIORITIES = new Set(['high', 'medium', 'low'])

/** 合法的 YYYY-MM-DD 日历日（拒绝 2026-02-30、2026-13-01 这类格式对但不存在的日期）。 */
export function isRealDay(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const at = new Date(Date.UTC(year, month - 1, day))
  return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day
}

export function newId() {
  const rand = Math.random().toString(36).slice(2, 6)
  return `t_${Date.now().toString(36)}_${rand}`
}

function asRecord(value) {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TodoError('invalid-input', '待办数据必须是对象')
  }
  return value
}

function text(value, max, field) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new TodoError('invalid-input', `${field} 必须是文本`)
  const out = value.trim()
  if (out.length > max) throw new TodoError('invalid-input', `${field} 过长（上限 ${max} 字）`)
  return out
}

function nullableText(value, max, field) {
  if (value === undefined || value === null || value === '') return null
  return text(value, max, field)
}

function pickPriority(value) {
  if (value === undefined || value === null || value === '') return null
  if (!PRIORITIES.has(value)) throw new TodoError('invalid-input', '优先级只能是 high / medium / low')
  return value
}

function pickDate(value) {
  if (value === undefined || value === null || value === '') return null
  if (!isRealDay(value)) throw new TodoError('invalid-input', '截止日期必须是真实存在的日期（YYYY-MM-DD）')
  return value
}

function pickTime(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !TIME_RE.test(value)) throw new TodoError('invalid-input', '截止时间必须是 00:00–23:59（HH:mm）')
  return value
}

function pickRepeat(value) {
  try {
    return normalizeRepeat(value)
  } catch (err) {
    throw new TodoError('invalid-input', err.message)
  }
}

export function normalizeCreate(input) {
  const source = asRecord(input)
  const title = text(source.title, 200, '标题')
  if (title === '') throw new TodoError('invalid-input', '标题不能为空')
  const now = new Date().toISOString()
  const repeat = pickRepeat(source.repeat)
  // 循环任务必须有起始日：没给就按创建当天兜底。缺了它 periodOccurrence 会返回 null，
  // 整条待办在列表和日历里都看不见，也勾不动（agent 建待办时经常只给 repeat）。
  const dueDate = pickDate(source.dueDate) ?? (repeat ? dateKey(new Date()) : null)
  return {
    id: newId(),
    title,
    note: text(source.note, 2000, '备注'),
    priority: pickPriority(source.priority),
    category: nullableText(source.category, 24, '分类'),
    dueDate,
    dueTime: pickTime(source.dueTime),
    done: false,
    repeat,
    completions: {},
    doneAt: null,
    doneBy: null,
    verifiedAt: null,
    createdAt: now,
    updatedAt: now,
  }
}

// §三红线：automation 不进 PATCHABLE —— taskId/status/lastSyncedAt 等同步结果字段只能由
// lib/automation.js 组装、经 store.setAutomation 落库，客户端与 agent 不可经 patch 直写伪造关联。
const PATCHABLE = new Set(['title', 'note', 'priority', 'category', 'dueDate', 'dueTime', 'repeat'])

export function applyPatch(todo, patch) {
  const source = asRecord(patch)
  const next = { ...todo }
  for (const key of Object.keys(source)) {
    if (!PATCHABLE.has(key)) continue
    if (key === 'title') {
      const value = text(source.title, 200, '标题')
      if (value === '') throw new TodoError('invalid-input', '标题不能为空')
      next.title = value
    } else if (key === 'note') next.note = text(source.note, 2000, '备注')
    else if (key === 'priority') next.priority = pickPriority(source.priority)
    else if (key === 'category') next.category = nullableText(source.category, 24, '分类')
    // 既有脏数据（历史上误写入的非法日期/时间）不阻塞其它字段的编辑：值没变就原样保留，变了才校验。
    else if (key === 'dueDate') next.dueDate = source.dueDate === todo.dueDate ? todo.dueDate : pickDate(source.dueDate)
    else if (key === 'dueTime') next.dueTime = source.dueTime === todo.dueTime ? todo.dueTime : pickTime(source.dueTime)
    else if (key === 'repeat') next.repeat = pickRepeat(source.repeat)
  }
  // 老数据补设循环时同样补起始日，避免它此后在列表里消失、勾不动。
  if (next.repeat && !next.dueDate) {
    const base = next.createdAt ? new Date(next.createdAt) : new Date()
    next.dueDate = dateKey(Number.isNaN(base.getTime()) ? new Date() : base)
  }
  next.updatedAt = new Date().toISOString()
  return next
}

const AUTOMATION_STATUS = new Set(['ok', 'partial', 'error', 'orphan'])

/**
 * §三 todo.automation 记录校验/规范化（记录组装在 lib/automation.js，这里只做 schema 防御）：
 * 老数据缺省 → undefined（语义 null，落盘不新增键）；形状非法（手改 JSON）→ null 丢弃；
 * 合法 → 按 schema 补全固定字段。status 枚举 ok | partial | error | orphan。
 */
export function sanitizeAutomationRecord(value) {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return {
    taskId: typeof value.taskId === 'string' && value.taskId !== '' ? value.taskId : null,
    enabled: value.enabled === true,
    time: typeof value.time === 'string' && TIME_RE.test(value.time) ? value.time : null,
    timeZone: typeof value.timeZone === 'string' && value.timeZone.trim() !== '' ? value.timeZone : null,
    target: 'new_once',
    status: AUTOMATION_STATUS.has(value.status) ? value.status : 'error',
    lastSyncedAt: typeof value.lastSyncedAt === 'string' && value.lastSyncedAt !== '' ? value.lastSyncedAt : null,
    updatedAt: typeof value.updatedAt === 'string' && value.updatedAt !== '' ? value.updatedAt : null,
    lastError: typeof value.lastError === 'string' && value.lastError !== '' ? value.lastError : null,
  }
}
