/**
 * Codex CLI / Desktop 会话监视层（只读）。
 *
 * 数据源（CODEX_HOME，默认 ~/.codex）：
 *   sessions/<Y>/<M>/<D>/rollout-*.jsonl
 *   archived_sessions/rollout-*.jsonl
 *
 * 状态只看 event_msg 的 task_started / task_complete / turn_aborted / error；
 * 历史对话只取 response_item 里 role=user/assistant 的 message 文本块，
 * function_call / tool 输出 / reasoning 一律不读出来。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { basenameOf } from './monitor.js'

export function codexHome() {
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME
  if (process.platform === 'win32' && process.env.USERPROFILE) return path.join(process.env.USERPROFILE, '.codex')
  return path.join(os.homedir(), '.codex')
}

export function listCodexFiles(rootDir) {
  const out = []
  const bases = [path.join(rootDir, 'sessions'), path.join(rootDir, 'archived_sessions')]
  const walk = (dir, depth) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (depth < 4) walk(full, depth + 1)
      } else if (ent.isFile() && ent.name.endsWith('.jsonl') && ent.name.startsWith('rollout-')) {
        try {
          const st = fs.statSync(full)
          out.push({ file: full, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          /* ignore */
        }
      }
    }
  }
  for (const base of bases) walk(base, 0)
  return out
}

function isoToMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string' && value) {
    const t = Date.parse(value)
    if (Number.isFinite(t)) return t
  }
  return 0
}

function isInjectedUserText(text) {
  if (!text) return true
  const low = text.replace(/^\s+/, '')
  if (low.startsWith('<app-context>') || low.startsWith('<permissions') || low.startsWith('<collaboration_mode>')) return true
  if (low.startsWith('# AGENTS.md')) return true
  if (/AGENTS\.md instructions/i.test(text.slice(0, 200))) return true
  if (low.startsWith('<system-reminder>')) return true
  if (low.startsWith('<environment_context>')) return true
  if (low.startsWith('<user_instructions>')) return true
  return false
}

/** Extract plain dialog text from Codex message content blocks. Never returns tool/reasoning blocks. */
export function codexTextFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const type = block.type
    if (type !== 'input_text' && type !== 'output_text' && type !== 'text') continue
    if (typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

export function codexDialogFromRecord(record) {
  const payload = record && record.payload
  if (!payload || payload.type !== 'message') return null
  const role = payload.role
  if (role !== 'user' && role !== 'assistant') return null
  const text = codexTextFromBlocks(payload.content)
  if (!text) return null
  if (role === 'user' && isInjectedUserText(text)) return null
  return {
    role,
    text,
    at: isoToMs(record.timestamp),
    lineId: payload.id || null,
    msgId: payload.id || null,
  }
}

function findLastUserText(records) {
  for (const record of records) {
    const msg = codexDialogFromRecord(record)
    if (msg && msg.role === 'user') return msg.text
  }
  return ''
}

function makeTitle(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return '未命名会话'
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean
}

const REASON_MAP = {
  task_complete: 'completed',
  turn_aborted: 'aborted',
  error: 'error',
}

export class CodexScanner {
  constructor(options = {}) {
    const {
      rootDir = codexHome(),
      now = () => Date.now(),
      recentWindowMs = 48 * 3600 * 1000,
      completedWindowMs = 12 * 3600 * 1000,
      scanStartTime = now(),
      maxFileBytes = 64 * 1024 * 1024,
    } = options
    this.rootDir = rootDir
    this.now = now
    this.recentWindowMs = recentWindowMs
    this.completedWindowMs = completedWindowMs
    this.scanStartTime = scanStartTime
    this.maxFileBytes = maxFileBytes
    this.tracked = new Map()
    this.notified = new Map()
    this.indexNames = this._readIndexNames()
  }

  _readIndexNames() {
    const names = new Map()
    for (const file of [path.join(this.rootDir, 'session_index.jsonl')]) {
      let text = ''
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch {
        continue
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const obj = JSON.parse(line)
          if (obj && typeof obj.id === 'string' && typeof obj.thread_name === 'string') names.set(obj.id, obj.thread_name)
        } catch {
          /* ignore */
        }
      }
    }
    return names
  }

  _newRecord(file) {
    return {
      file,
      offset: 0,
      mtimeMs: 0,
      size: 0,
      sessionId: '',
      cwd: '',
      title: '',
      started: false,
      lastActivityAt: 0,
      lastTurnStart: null,
      lastTurnEnd: null,
      maxEndLine: -1,
      lineNo: 0,
      titleFromEvent: '',
      seedDone: false,
    }
  }

  _applyLine(rec, record) {
    if (!record || typeof record !== 'object') return
    const type = record.type
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : {}
    const ts = isoToMs(record.timestamp)
    if (ts > rec.lastActivityAt) rec.lastActivityAt = ts
    if (type === 'session_meta') {
      if (typeof payload.id === 'string' && payload.id) rec.sessionId = payload.id
      if (typeof payload.cwd === 'string' && payload.cwd) rec.cwd = payload.cwd
      if (!rec.title) {
        const name = this.indexNames.get(rec.sessionId)
        if (name) rec.title = name
      }
      return
    }
    if (type === 'event_msg') {
      const ptype = payload.type
      if (ptype === 'task_started') {
        const turnId = payload.turn_id || payload.turnId || null
        const start = ts || this.now()
        rec.started = true
        rec.lastTurnStart = { turnId, at: start, line: rec.lineNo }
        rec.lastActivityAt = Math.max(rec.lastActivityAt, start)
        return
      }
      if (ptype === 'task_complete' || ptype === 'turn_aborted' || ptype === 'error') {
        const reason = REASON_MAP[ptype] || (ptype === 'turn_aborted' ? 'aborted' : 'error')
        const endAt = ts || this.now()
        const turnId = payload.turn_id || payload.turnId || null
        const start = rec.lastTurnStart && (turnId == null || rec.lastTurnStart.turnId == null || rec.lastTurnStart.turnId === turnId || ptype !== 'task_complete')
          ? rec.lastTurnStart
          : null
        let durationMs = Number.isFinite(payload.duration_ms) ? Math.max(0, payload.duration_ms) : null
        if (durationMs === null && start && start.at) durationMs = Math.max(0, endAt - start.at)
        const end = { turnId, at: endAt, reason, durationMs, line: rec.lineNo }
        if (rec.lineNo > rec.maxEndLine) {
          rec.newEnd = end
          rec.maxEndLine = rec.lineNo
        }
        if (!rec.lastTurnEnd || rec.lineNo >= rec.lastTurnEnd.line) rec.lastTurnEnd = end
        rec.lastActivityAt = Math.max(rec.lastActivityAt, endAt)
        return
      }
      if (ptype === 'thread_name' || ptype === 'session_title') {
        const name = typeof payload.name === 'string' ? payload.name : typeof payload.title === 'string' ? payload.title : ''
        if (name.trim()) rec.titleFromEvent = name.trim()
        return
      }
    }
    if (type === 'response_item') {
      const msg = codexDialogFromRecord(record)
      if (msg && msg.role === 'user' && !rec.title) {
        rec.title = makeTitle(msg.text)
      }
    }
  }

  _isRunning(rec) {
    if (!rec.lastTurnStart) return false
    if (!rec.lastTurnEnd) return true
    if (rec.lastTurnStart.at !== rec.lastTurnEnd.at) return rec.lastTurnStart.at > rec.lastTurnEnd.at
    return (rec.lastTurnStart.line || 0) > rec.lastTurnEnd.line
  }

  _readFile(rec, st, completions) {
    const buf = fs.readFileSync(rec.file)
    if (buf.length === 0) return
    const text = buf.toString('utf8')
    const lines = text.split('\n')
    rec.lineNo = 0
    rec.lastTurnStart = null
    rec.lastTurnEnd = null
    rec.maxEndLine = -1
    rec.newEnd = null
    rec.title = ''
    rec.titleFromEvent = ''
    let isFirst = true
    for (const raw of lines) {
      if (!raw.trim()) continue
      rec.lineNo += 1
      let record
      try {
        record = JSON.parse(raw)
      } catch {
        continue
      }
      if (isFirst) {
        isFirst = false
        if (record.type === 'session_meta') this._applyLine(rec, record)
        continue
      }
      this._applyLine(rec, record)
    }
    if (rec.titleFromEvent) rec.title = rec.titleFromEvent
    if (!rec.sessionId) {
      const m = path.basename(rec.file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)
      if (m) rec.sessionId = m[1]
    }
    rec.offset = buf.length
    rec.mtimeMs = st.mtimeMs
    rec.size = st.size
    rec.seedDone = true
    if (rec.newEnd) {
      const end = rec.newEnd
      rec.newEnd = null
      if (!this.scanStartTime || end.at > this.scanStartTime) {
        const key = `${rec.sessionId}|${end.turnId || end.line}|${end.reason}`
        if (!this.notified.has(key)) {
          this.notified.set(key, end.at)
          completions.push(this._completionOf(rec, end))
        }
      }
    }
  }

  _completionOf(rec, end) {
    return {
      source: 'codex',
      sessionId: rec.sessionId,
      title: rec.title || '未命名会话',
      workspace: basenameOf(rec.cwd),
      workspaceId: rec.cwd ? 'cwd:' + rec.cwd : '',
      cwd: rec.cwd,
      endedAt: end.at,
      durationMs: end.durationMs,
      reason: end.reason,
      turn: end.turnId || null,
      seq: end.line,
    }
  }

  scan() {
    const now = this.now()
    const files = listCodexFiles(this.rootDir)
    const seen = new Set()
    const completions = []
    for (const { file, size, mtimeMs } of files) {
      if (size > this.maxFileBytes) continue
      seen.add(file)
      let rec = this.tracked.get(file)
      if (!rec) {
        if (now - mtimeMs > this.recentWindowMs) continue
        rec = this._newRecord(file)
        this.tracked.set(file, rec)
      } else if (rec.size === size && rec.mtimeMs === mtimeMs) {
        continue
      }
      let st
      try {
        st = fs.statSync(file)
      } catch {
        continue
      }
      // Codex rollouts are append-only text; a truncation resets the view.
      if (rec.size > size) {
        rec = this._newRecord(file)
        this.tracked.set(file, rec)
      }
      try {
        this._readFile(rec, st, completions)
      } catch {
        /* 下一轮重试 */
      }
    }
    for (const key of [...this.tracked.keys()]) {
      if (!seen.has(key)) this.tracked.delete(key)
    }
    return { snapshot: this.snapshot(now), completions }
  }

  snapshot(now = this.now()) {
    const running = []
    const completed = []
    const all = []
    for (const rec of this.tracked.values()) {
      if (!rec.sessionId) continue
      const lastActivityAt = rec.lastActivityAt || rec.mtimeMs
      const isRunning = this._isRunning(rec)
      const ended = rec.lastTurnEnd || null
      const recentEnd = Boolean(ended && !isRunning && now - ended.at <= this.completedWindowMs)
      const base = {
        source: 'codex',
        sessionId: rec.sessionId,
        title: rec.title || '未命名会话',
        workspace: basenameOf(rec.cwd),
        workspaceId: rec.cwd ? 'cwd:' + rec.cwd : '',
        cwd: rec.cwd,
        lastActivityAt,
      }
      const allItem = { ...base, status: isRunning ? 'running' : recentEnd ? 'completed' : 'idle' }
      if (isRunning) {
        allItem.runningSince = rec.lastTurnStart.at || rec.lastActivityAt
        allItem.quietMs = Math.max(0, now - (rec.lastActivityAt || now))
        running.push({
          ...base,
          runningSince: rec.lastTurnStart.at || rec.lastActivityAt,
          runningSeq: null,
          quietMs: Math.max(0, now - (rec.lastActivityAt || now)),
        })
      }
      if (ended) {
        allItem.endedAt = ended.at
        allItem.durationMs = ended.durationMs
        allItem.reason = ended.reason
        allItem.turn = ended.turnId || null
        if (recentEnd) {
          completed.push({
            ...base,
            endedAt: ended.at,
            durationMs: ended.durationMs,
            reason: ended.reason,
            turn: ended.turnId || null,
          })
        }
      }
      all.push(allItem)
    }
    all.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
    running.sort((a, b) => a.runningSince - b.runningSince)
    completed.sort((a, b) => b.endedAt - a.endedAt)
    return {
      updatedAt: now,
      codexRoot: this.rootDir,
      running,
      completed,
      all,
      subagents: [],
    }
  }
}

function codexKindLabel(reason) {
  if (reason === 'completed') return '已完成'
  if (reason === 'error') return '出错'
  if (reason === 'aborted' || reason === 'interrupted') return '已中断'
  return '已结束'
}

/** 从 rollout 记录（时间升序）汇总「对面正在做什么」。 */
export function codexProgressFromRecords(records, now = Date.now()) {
  const progress = {
    running: false,
    pendingTool: null,
    lastTool: null,
    lastAssistant: null,
    lastEventAt: 0,
    lastEventType: '',
    lastUserAt: 0,
    turnStartedAt: 0,
    lastEndReason: '',
    activity: 'idle',
    label: '',
    detail: '',
  }
  let running = false
  let lastEndReason = ''
  const pending = new Map()
  for (const record of records || []) {
    if (!record || typeof record !== 'object') continue
    const ts = isoToMs(record.timestamp)
    const type = record.type
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : {}
    if (ts && ts >= progress.lastEventAt) {
      progress.lastEventAt = ts
      progress.lastEventType = type + (payload.type ? `/${payload.type}` : '')
    }
    if (type === 'event_msg') {
      const ptype = payload.type
      if (ptype === 'task_started') {
        running = true
        progress.turnStartedAt = ts || progress.lastEventAt
        pending.clear()
        progress.lastTool = null
        progress.lastAssistant = null
      } else if (ptype === 'task_complete' || ptype === 'turn_aborted' || ptype === 'error') {
        running = false
        lastEndReason = REASON_MAP[ptype] || (ptype === 'turn_aborted' ? 'aborted' : 'error')
      } else if (ptype === 'user_message') {
        if (ts) progress.lastUserAt = ts
      } else if (ptype === 'agent_message') {
        const text = typeof payload.message === 'string' ? payload.message : ''
        if (text) progress.lastAssistant = { at: ts || 0, textPreview: text.slice(0, 600), hasText: true, hasToolCalls: false }
      }
    } else if (type === 'response_item') {
      const ptype = payload.type
      if (ptype === 'function_call' || ptype === 'custom_tool_call') {
        const callId = payload.call_id || payload.callId || `call-${pending.size}`
        const name = payload.name || '工具'
        const args = ptype === 'custom_tool_call' ? payload.input : payload.arguments
        pending.set(callId, {
          name,
          startedAt: ts || progress.lastEventAt,
          argsPreview: String(args || '').replace(/\s+/g, ' ').slice(0, 160),
        })
      } else if (ptype === 'function_call_output' || ptype === 'custom_tool_call_output') {
        const callId = payload.call_id || payload.callId || ''
        const call = pending.get(callId)
        if (call) {
          pending.delete(callId)
          const finishedAt = ts || progress.lastEventAt
          progress.lastTool = {
            name: call.name,
            startedAt: call.startedAt,
            finishedAt,
            durationMs: Math.max(0, finishedAt - call.startedAt),
          }
        }
      } else if (ptype === 'message' && payload.role === 'assistant') {
        const text = codexTextFromBlocks(payload.content)
        if (text) progress.lastAssistant = { at: ts || 0, textPreview: text.slice(0, 600), hasText: true, hasToolCalls: false }
      } else if (ptype === 'message' && payload.role === 'user') {
        const text = codexTextFromBlocks(payload.content)
        if (text && !isInjectedUserText(text) && ts) progress.lastUserAt = ts
      }
    }
  }
  progress.running = running
  progress.lastEndReason = lastEndReason
  progress.quietMs = Math.max(0, now - (progress.lastEventAt || now))
  if (running) {
    const pendingTool = pending.size ? [...pending.values()][pending.size - 1] : null
    if (pendingTool) {
      progress.activity = 'tool'
      progress.pendingTool = pendingTool
      progress.label = `正在调用工具 ${pendingTool.name}…`
      progress.detail = pendingTool.argsPreview
    } else if (progress.lastTool) {
      progress.activity = 'thinking'
      progress.label = `工具 ${progress.lastTool.name} 已返回，整理下一步…`
    } else {
      progress.activity = 'generating'
      progress.label = '正在生成回复…'
    }
  } else if (lastEndReason) {
    progress.activity = 'idle'
    progress.label = codexKindLabel(lastEndReason)
  } else {
    progress.activity = 'idle'
    progress.label = '空闲'
  }
  return progress
}

/** Read only user/assistant dialog text from a Codex rollout file (no tool/reasoning records). */
export function readCodexDialog(file, { limit = 80, maxBytes = 32 * 1024 * 1024 } = {}) {
  let fd
  let size
  try {
    fd = fs.openSync(file, 'r')
    size = fs.fstatSync(fd).size
  } catch {
    if (fd !== undefined) try { fs.closeSync(fd) } catch { /* ignore */ }
    return []
  }
  try {
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    const buf = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, start + read)
      if (n <= 0) break
      read += n
    }
    let text = buf.subarray(0, read).toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    const messages = []
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue
      let record
      try {
        record = JSON.parse(raw)
      } catch {
        continue
      }
      const msg = codexDialogFromRecord(record)
      if (msg) messages.push({ role: msg.role, text: msg.text.slice(0, 20000), at: msg.at || 0, id: msg.lineId || null })
    }
    return messages.slice(-limit)
  } finally {
    try { fs.closeSync(fd) } catch { /* ignore */ }
  }
}
