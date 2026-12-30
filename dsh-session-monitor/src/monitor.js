/**
 * DSH 会话监视器 —— 只读扫描层（纯 Node，不依赖 Electron，可单测）。
 *
 * 数据源：<DSH_HOME>/sessions/<编码工作区>/<session-目录>/session.v4.jsonl.zstd
 * 日志是按 append 写出的 zstd 帧序列：整文件可一次解压，增量部分从上次字节偏移继续解压。
 *
 * 状态判定只认显式标记，不猜内容：
 *   - 会话「运行中」= 最后一个 turn/start 的 seq 大于最后一个 turn/end 的 seq
 *   - 「刚完成」= 出现新的 turn/end（reason.kind: completed / aborted / interrupted / error）
 *   - 子代理会话（header.delegationDepth > 0）不展示、不通知（借鉴 Agent Island 的做法）
 *   - 首次扫描只建基线：启动前已存在的完成事件不补发通知；启动后新完成的才通知
 *
 * 不写任何会话文件；不读消息正文（只用事件类型、时间、seq、标题、cwd）。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export const LOG_FILE_NAME = 'session.v4.jsonl.zstd'
const DEFAULT_RECENT_WINDOW_MS = 48 * 3600 * 1000 // 发现新文件时，只看最近 48h 内修改过的会话
const DEFAULT_COMPLETED_WINDOW_MS = 12 * 3600 * 1000 // “最近完成”里的会话保留 12h
const MAX_READ_RETRY = 3

export function listSessionFiles(sessionsRoot) {
  const out = []
  let wsEntries
  try {
    wsEntries = fs.readdirSync(sessionsRoot, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ws of wsEntries) {
    if (!ws.isDirectory()) continue
    const wsPath = path.join(sessionsRoot, ws.name)
    let sessionEntries
    try {
      sessionEntries = fs.readdirSync(wsPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const s of sessionEntries) {
      if (!s.isDirectory()) continue
      const file = path.join(wsPath, s.name, LOG_FILE_NAME)
      try {
        if (fs.statSync(file).isFile()) out.push({ file, dirName: s.name })
      } catch {
        /* 会话目录里没有日志就跳过 */
      }
    }
  }
  return out
}

export function basenameOf(p) {
  const value = String(p || '').replace(/[\\/]+$/, '')
  if (value === '') return ''
  const parts = value.split(/[\\/]/)
  return parts[parts.length - 1] || value
}

function readRange(file, start, end) {
  const length = end - start
  const buf = Buffer.alloc(length)
  const fd = fs.openSync(file, 'r')
  try {
    let offset = 0
    while (offset < length) {
      const n = fs.readSync(fd, buf, offset, length - offset, start + offset)
      if (n <= 0) break
      offset += n
    }
    return buf.subarray(0, offset)
  } finally {
    fs.closeSync(fd)
  }
}

function decompress(buf) {
  return zlib.zstdDecompressSync(buf).toString('utf8')
}

function parseLines(text, partial) {
  const combined = (partial || '') + text
  const lines = combined.split('\n')
  const rest = lines.pop() ?? ''
  const events = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const event = JSON.parse(trimmed)
      if (event && typeof event === 'object') events.push(event)
    } catch {
      /* 坏行忽略，不让一行毁掉整场扫描 */
    }
  }
  return { events, partial: rest }
}

export class SessionScanner {
  constructor(options) {
    const {
      sessionsRoot,
      now = () => Date.now(),
      recentWindowMs = DEFAULT_RECENT_WINDOW_MS,
      completedWindowMs = DEFAULT_COMPLETED_WINDOW_MS,
      scanStartTime = now(),
      maxFileBytes = Number.POSITIVE_INFINITY,
    } = options || {}
    if (!sessionsRoot) throw new Error('sessionsRoot is required')
    this.sessionsRoot = sessionsRoot
    this.now = now
    this.recentWindowMs = recentWindowMs
    this.completedWindowMs = completedWindowMs
    this.scanStartTime = scanStartTime
    this.maxFileBytes = maxFileBytes
    this.tracked = new Map() // file path -> record
  }

  _newRecord(file) {
    return {
      file,
      offset: 0,
      partial: '',
      mtimeMs: 0,
      sessionId: path.basename(path.dirname(file)).replace(/^session-/, ''),
      dirName: path.basename(path.dirname(file)),
      cwd: '',
      depth: 0,
      seeded: false,
      title: '',
      lastSeq: -1,
      lastEventTime: 0,
      turnStarts: new Map(),
      lastTurnStart: null,
      lastTurnEnd: null,
      maxEndSeq: -Infinity,
      notifiedEndSeq: -Infinity,
      baselineReady: false,
      readFailures: 0,
      newEnds: [],
    }
  }

  _applyEvent(rec, ev) {
    if (ev.type === 'session') {
      if (typeof ev.id === 'string' && ev.id !== '') rec.sessionId = ev.id
      if (typeof ev.cwd === 'string' && ev.cwd !== '') rec.cwd = ev.cwd
      if (Number.isFinite(ev.delegationDepth)) rec.depth = ev.delegationDepth
      if (ev.isSeeded === true) rec.seeded = true
      return
    }
    const seq = Number.isFinite(ev.seq) ? ev.seq : null
    if (seq !== null && seq > rec.lastSeq) rec.lastSeq = seq
    const time = Number.isFinite(ev.time) ? ev.time : 0
    if (time > rec.lastEventTime) rec.lastEventTime = time

    if (ev.type === 'session/title') {
      const title = ev.data && typeof ev.data.title === 'string' ? ev.data.title.trim() : ''
      if (title !== '') rec.title = title
      return
    }
    if (ev.type === 'turn/start') {
      const turn = ev.data && ev.data.turn !== undefined ? ev.data.turn : seq
      const start = { seq: seq ?? 0, time, turn }
      rec.turnStarts.set(turn, start)
      if (!rec.lastTurnStart || start.seq >= rec.lastTurnStart.seq) rec.lastTurnStart = start
      return
    }
    if (ev.type === 'turn/end') {
      const endSeq = seq ?? 0
      const turn = ev.data && ev.data.turn !== undefined ? ev.data.turn : undefined
      const reason = ev.data && ev.data.reason && typeof ev.data.reason.kind === 'string' ? ev.data.reason.kind : 'unknown'
      const start = rec.turnStarts.get(turn) || null
      const end = { seq: endSeq, time, turn, reason, durationMs: start && start.time ? Math.max(0, time - start.time) : null }
      if (endSeq > rec.maxEndSeq) {
        rec.newEnds.push(end) // 供调用方决定是否发射通知
        rec.maxEndSeq = endSeq
      }
      if (!rec.lastTurnEnd || endSeq >= rec.lastTurnEnd.seq) rec.lastTurnEnd = end
    }
  }

  _isRunning(rec) {
    if (!rec.lastTurnStart) return false
    if (!rec.lastTurnEnd) return true
    return rec.lastTurnStart.seq > rec.lastTurnEnd.seq
  }

  _completionOf(rec, end) {
    return {
      sessionId: rec.sessionId,
      title: rec.title || '未命名会话',
      workspace: basenameOf(rec.cwd),
      cwd: rec.cwd,
      endedAt: end.time,
      durationMs: end.durationMs,
      reason: end.reason,
      turn: end.turn,
      seq: end.seq,
    }
  }

  _readInitial(rec, st, now, completions) {
    const buf = readRange(rec.file, 0, st.size)
    let text
    try {
      text = decompress(buf)
    } catch {
      rec.readFailures += 1
      return false
    }
    const { events, partial } = parseLines(text, '')
    rec.partial = partial
    for (const ev of events) this._applyEvent(rec, ev)
    rec.offset = st.size
    rec.mtimeMs = st.mtimeMs
    rec.baselineReady = true
    const ends = rec.newEnds
    rec.newEnds = []
    // 会话在本次启动之后才完成的（哪怕第一次读到它时已经结束）→ 补一条通知
    for (const end of ends) {
      if (rec.depth !== 0) continue
      if (end.time <= this.scanStartTime) continue
      if (end.seq <= rec.notifiedEndSeq) continue
      rec.notifiedEndSeq = end.seq
      completions.push(this._completionOf(rec, end))
    }
    return true
  }

  _readDelta(rec, st, completions) {
    const buf = readRange(rec.file, rec.offset, st.size)
    if (buf.length === 0) return false
    let text
    try {
      text = decompress(buf)
    } catch {
      // 写方可能只写了一半帧，下一轮再试
      rec.readFailures += 1
      return false
    }
    const { events, partial } = parseLines(text, rec.partial)
    rec.partial = partial
    for (const ev of events) this._applyEvent(rec, ev)
    rec.offset = st.size
    rec.mtimeMs = st.mtimeMs
    rec.readFailures = 0
    const ends = rec.newEnds
    rec.newEnds = []
    for (const end of ends) {
      if (rec.depth !== 0) continue
      if (end.seq <= rec.notifiedEndSeq) continue
      rec.notifiedEndSeq = end.seq
      completions.push(this._completionOf(rec, end))
    }
    return true
  }

  scan() {
    const now = this.now()
    const files = listSessionFiles(this.sessionsRoot)
    const seenFiles = new Set()
    const completions = []

    for (const { file } of files) {
      let st
      try {
        st = fs.statSync(file)
      } catch {
        continue
      }
      if (st.size > this.maxFileBytes) continue
      seenFiles.add(file)
      let rec = this.tracked.get(file)
      if (!rec) {
        if (now - st.mtimeMs > this.recentWindowMs) continue // 太老的历史会话不追
        rec = this._newRecord(file)
        this.tracked.set(file, rec)
        if (!this._readInitial(rec, st, now, completions)) {
          if (rec.readFailures >= MAX_READ_RETRY) this.tracked.delete(file)
        }
        continue
      }
      if (st.size === rec.offset && st.mtimeMs === rec.mtimeMs) continue
      if (st.size < rec.offset) {
        // 文件被重写/压缩变短：从头重读，但保留 maxEndSeq 防重复通知
        rec.offset = 0
        rec.partial = ''
        rec.turnStarts = new Map()
        rec.lastTurnStart = null
        rec.lastTurnEnd = null
        rec.newEnds = []
        if (!this._readInitial(rec, st, now, completions)) {
          /* 保持旧状态，下一轮重试 */
        }
        continue
      }
      this._readDelta(rec, st, completions)
    }

    for (const key of [...this.tracked.keys()]) {
      if (!seenFiles.has(key)) this.tracked.delete(key)
    }

    return { snapshot: this.snapshot(now), completions }
  }

  snapshot(now = this.now()) {
    const running = []
    const completed = []
    for (const rec of this.tracked.values()) {
      if (!rec.baselineReady) continue
      if (rec.depth !== 0) continue
      const lastActivityAt = rec.lastEventTime || rec.mtimeMs
      const base = {
        sessionId: rec.sessionId,
        title: rec.title || '未命名会话',
        workspace: basenameOf(rec.cwd),
        cwd: rec.cwd,
        lastActivityAt,
      }
      if (this._isRunning(rec)) {
        running.push({
          ...base,
          runningSince: rec.lastTurnStart.time || lastActivityAt,
          runningSeq: rec.lastTurnStart.seq,
          quietMs: Math.max(0, now - (lastActivityAt || now)),
        })
      } else if (rec.lastTurnEnd && now - rec.lastTurnEnd.time <= this.completedWindowMs) {
        completed.push({
          ...base,
          endedAt: rec.lastTurnEnd.time,
          durationMs: rec.lastTurnEnd.durationMs,
          reason: rec.lastTurnEnd.reason,
          turn: rec.lastTurnEnd.turn,
        })
      }
    }
    running.sort((a, b) => a.runningSince - b.runningSince)
    completed.sort((a, b) => b.endedAt - a.endedAt)
    return {
      updatedAt: now,
      sessionsRoot: this.sessionsRoot,
      running,
      completed,
    }
  }
}

export function emptySnapshot(sessionsRoot, error) {
  return { updatedAt: Date.now(), sessionsRoot: sessionsRoot || null, running: [], completed: [], error: error || null }
}
