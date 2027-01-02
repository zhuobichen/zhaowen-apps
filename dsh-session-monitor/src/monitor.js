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
import { DshMetadata, dshHomeFromSessionsRoot, bareSessionId, withSessionPrefix } from './dsh-meta.js'

export const LOG_FILE_NAME = 'session.v4.jsonl.zstd'
const DEFAULT_RECENT_WINDOW_MS = 48 * 3600 * 1000 // 发现新文件时，只看最近 48h 内修改过的会话
const DEFAULT_COMPLETED_WINDOW_MS = 12 * 3600 * 1000 // “最近完成”里的会话保留 12h

// DSH writes independent Zstandard frames for each append batch. Node's
// zstdDecompressSync decodes only the first frame, so feed frames separately.
export function scanZstdFrames(buf) {
  if (buf.length < 4) return buf.length > 0 ? { frames: [], tornStart: 0 } : { frames: [] }
  if (buf.readUInt32LE(0) !== 0xfd2fb528) {
    // Back-compat with the original one-frame whole-buffer encoding.
    try { zlib.zstdDecompressSync(buf); return { frames: [{ start: 0, end: buf.length }], single: true } } catch { return { frames: [], tornStart: 0, invalidMagic: true } }
  }
  const frames = []
  let offset = 0
  while (offset + 4 <= buf.length) {
    const start = offset
    if (buf.readUInt32LE(offset) !== 0xfd2fb528) return { frames, tornStart: start, invalidMagic: true }
    offset += 4
    if (offset >= buf.length) return { frames, tornStart: start }
    const descriptor = buf[offset++]
    if ((descriptor & 0x18) !== 0 || (descriptor & 3) === 3) return { frames, tornStart: start, invalidMagic: true }
    const sizeFlag = descriptor >>> 6
    const single = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const contentSizeBytes = sizeFlag === 0 ? (single ? 1 : 0) : 1 << sizeFlag
    offset += (single ? 0 : 1) + contentSizeBytes
    if (offset > buf.length) return { frames, tornStart: start }
    for (;;) {
      if (offset + 3 > buf.length) return { frames, tornStart: start }
      const block = buf.readUIntLE(offset, 3)
      offset += 3
      const type = (block >>> 1) & 3
      const length = type === 1 ? 1 : block >>> 3
      if (type === 3 || offset + length > buf.length) return { frames, tornStart: start }
      offset += length
      if (block & 1) break
    }
    offset += checksum ? 4 : 0
    if (offset > buf.length) return { frames, tornStart: start }
    frames.push({ start, end: offset })
  }
  return { frames, ...(offset < buf.length ? { tornStart: offset } : {}) }
}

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

function decodeFrame(buf) {
  try {
    return zlib.zstdDecompressSync(buf).toString('utf8')
  } catch {
    // A partial frame can still emit a complete final JSONL line. It is only
    // tentative until the rest of the frame / following magic validates.
    return zlib.zstdDecompressSync(buf, { finishFlush: zlib.constants.ZSTD_e_flush }).toString('utf8')
  }
}

function seqGap(rec, seq) {
  return seq !== rec.lastSeq + 1
}

function parseLines(text, rec) {
  const lines = text.split('\n')
  rec.partial = lines.pop() ?? ''
  for (const line of lines) {
    if (line.trim() === '') continue
    try {
      const event = JSON.parse(line)
      if (!event || typeof event !== 'object' || Array.isArray(event)) { rec.badLine = true; continue }
      rec.events.push(event)
    } catch {
      rec.badLine = true
    }
  }
}

export function createViewerState() {
  return {
    offset: 0, mtimeMs: 0, dev: 0, ino: 0,
    events: [], partial: '', badLine: false,
    sessionId: '', cwd: '', depth: 0, parentId: '', seeded: false, title: '',
    lastSeq: -1, lastEventTime: 0, turnStarts: new Map(), lastTurnStart: null, lastTurnEnd: null,
    baselineReady: false, readFailures: 0, invalidFormat: false, badLine: false,
    newEnds: [], maxEndSeq: -Infinity,
  }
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
      notifyEndedSeqs = null,
      dshHome = dshHomeFromSessionsRoot(sessionsRoot),
    } = options || {}
    // Last epoch, per session + turn + reason. Matches the mobile service's
    // completion key (without endedAt) so the same completion never replays.
    this.notified = new Map()
    for (const key of Array.isArray(notifyEndedSeqs) ? notifyEndedSeqs : []) this.notified.set(String(key), 0)
    if (!sessionsRoot) throw new Error('sessionsRoot is required')
    this.sessionsRoot = sessionsRoot
    this.now = now
    this.recentWindowMs = recentWindowMs
    this.completedWindowMs = completedWindowMs
    this.scanStartTime = scanStartTime
    this.maxFileBytes = maxFileBytes
    this.metadata = new DshMetadata({ dshHome })
    this.tracked = new Map() // file path -> record
    this._statById = new Map() // bare session id -> file mtimeMs (for sessions too old to track)
  }

  _newRecord(file) {
    const rec = createViewerState()
    rec.file = file
    rec.partial = ''
    rec.sessionId = path.basename(path.dirname(file)).replace(/^session-/, '')
    rec.dirName = path.basename(path.dirname(file))
    return rec
  }

  _applyEvent(rec, ev) {
    try {
      if (ev.type === 'session') {
        if (typeof ev.id === 'string' && ev.id !== '') rec.sessionId = ev.id
        if (typeof ev.cwd === 'string' && ev.cwd !== '') rec.cwd = ev.cwd
        if (Number.isInteger(ev.delegationDepth) && ev.delegationDepth >= 0) rec.depth = ev.delegationDepth
        else if (ev.origin === 'subagent' || ev.parentSession) rec.depth = 1
        if (typeof ev.parentSession === 'string' && ev.parentSession !== '') rec.parentId = withSessionPrefix(ev.parentSession)
        if (ev.isSeeded === true) rec.seeded = true
        return
      }
      if (!Number.isSafeInteger(ev.seq) || ev.seq < 0 || ev.seq <= rec.lastSeq) return
      if (seqGap(rec, ev.seq)) return
      const seq = ev.seq
      rec.lastSeq = seq
      const time = Number.isFinite(ev.time) ? ev.time : 0
      if (time > rec.lastEventTime) rec.lastEventTime = time
      const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
      if (ev.type === 'session/title') {
        const title = typeof data.title === 'string' ? data.title.trim() : ''
        if (title !== '') rec.title = title
        return
      }
      if (ev.type === 'turn/start') {
        // Runtime V4 stores a flat envelope ({type, seq, time, data}). The
        // earlier flat fixtures use data.turn; accept both without reading
        // any message body.
        const turn = data.turn !== undefined ? data.turn : seq
        const start = { seq, time, turn }
        rec.turnStarts.set(turn, start)
        if (!rec.lastTurnStart || seq >= rec.lastTurnStart.seq) rec.lastTurnStart = start
        return
      }
      if (ev.type === 'turn/end') {
        const turn = data.turn
        const reason = typeof data.reason?.kind === 'string' ? data.reason.kind : 'unknown'
        const start = rec.turnStarts.get(turn) || null
        const end = { seq, time, turn, reason, durationMs: start && start.time && time ? Math.max(0, time - start.time) : null }
        if (seq > rec.maxEndSeq) {
          rec.newEnds.push(end)
          rec.maxEndSeq = seq
        }
        if (!rec.lastTurnEnd || seq >= rec.lastTurnEnd.seq) rec.lastTurnEnd = end
      }
    } catch {
      /* unknown extension payload: ignore */
    }
  }

  _isRunning(rec) {
    if (!rec.lastTurnStart) return false
    if (!rec.lastTurnEnd) return true
    return rec.lastTurnStart.seq > rec.lastTurnEnd.seq
  }

  _completionOf(rec, end) {
    return {
      source: 'dsh',
      sessionId: rec.sessionId,
      title: this.metadata.titleOf(rec.sessionId, rec.title || '') || '未命名会话',
      workspace: this.metadata.workspaceOf(rec.sessionId, rec.cwd),
      workspaceId: this.metadata.workspaceIdOf(rec.sessionId, rec.cwd),
      cwd: rec.cwd,
      endedAt: end.time,
      durationMs: end.durationMs,
      reason: end.reason,
      turn: end.turn,
      seq: end.seq,
    }
  }

  _readInitial(rec, st, completions) {
    const buf = readRange(rec.file, 0, st.size)
    if (buf.length === 0) return false
    // Parse a fresh view atomically: a retry on a half-written log must not
    // apply its complete prefix twice or keep timestamps/titles from it.
    let fresh = createViewerState()
    Object.assign(fresh, {
      file: rec.file, dirName: rec.dirName, sessionId: rec.sessionId,
      partial: '', events: [], mtimeMs: st.mtimeMs, dev: st.dev ?? null, ino: st.ino ?? null,
    })
    const { frames, tornStart, invalidMagic } = scanZstdFrames(buf)
    if (invalidMagic || frames.length === 0) {
      fresh.invalidFormat = true
      Object.assign(rec, fresh)
      rec.readFailures += 1
      return false
    }
    let header
    try {
      header = decodeFrame(buf.subarray(frames[0].start, frames[0].end)).trim()
      const h = JSON.parse(header)
      if (h.type !== 'session' || !Number.isSafeInteger(h.version) || h.version < 1) throw Error('not a session header')
      if (h.version > 4) throw Error('unsupported future format')
      this._applyEvent(fresh, h)
    } catch {
      fresh.invalidFormat = true
      Object.assign(rec, fresh)
      rec.readFailures += 1
      return false
    }
    const validEnd = frames[frames.length - 1].end
    let complete = tornStart === undefined
    let tailMode = false
    if (frames.length > 40) {
      // 启动时不要在几百 MB 的旧日志上逐帧全读：从尾部往前找最近的
      // turn 边界 / 标题即可确定当前状态。只有后续追加时才重新完整校验。
      tailMode = true
      let title = ''
      let lastStart = null
      let lastEnd = null
      let latestBoundary = null
      let lastEventTime = 0
      let lastSeq = -1
      const frameEvents = (idx) => {
        const frame = frames[idx]
        const out = []
        try {
          const text = decodeFrame(buf.subarray(frame.start, frame.end))
          for (const line of text.split('\n')) {
            if (!line.trim()) continue
            try {
              const ev = JSON.parse(line)
              if (ev && typeof ev === 'object') out.push(ev)
            } catch {
              /* ignore malformed line */
            }
          }
        } catch {
          return null
        }
        return out
      }
      const fromEnd = Math.max(1, frames.length - 30)
      for (let fi = frames.length - 1; fi >= fromEnd; fi--) {
        const events = frameEvents(fi)
        if (!events) continue
        for (const ev of events) {
          if (Number.isSafeInteger(ev.seq) && ev.seq > lastSeq) lastSeq = ev.seq
          if (Number.isFinite(ev.time) && ev.time > lastEventTime) lastEventTime = ev.time
        }
        for (let j = events.length - 1; j >= 0; j--) {
          const ev = events[j]
          if (!title && ev.type === 'session/title' && typeof ev.data?.title === 'string') title = ev.data.title.trim()
          if (!latestBoundary && (ev.type === 'turn/end' || ev.type === 'turn/start')) {
            latestBoundary = ev.type
            if (ev.type === 'turn/end') {
              lastEnd = {
                seq: ev.seq,
                time: ev.time || 0,
                turn: ev.data?.turn,
                reason: typeof ev.data?.reason?.kind === 'string' ? ev.data.reason.kind : 'unknown',
                durationMs: null,
              }
            } else {
              lastStart = { seq: ev.seq, time: ev.time || 0, turn: ev.data?.turn }
            }
          } else if (latestBoundary === 'turn/end' && lastEnd && !lastStart && ev.type === 'turn/start' && ev.data?.turn === lastEnd.turn) {
            lastStart = { seq: ev.seq, time: ev.time || 0, turn: ev.data?.turn }
          }
          if (latestBoundary && ev.type === 'turn/start' && lastEnd && lastStart && lastStart.seq === ev.seq) break
        }
        if (latestBoundary === 'turn/start') break
        if (latestBoundary === 'turn/end' && lastStart) break
        if (title && latestBoundary === 'turn/end' && lastStart) break
      }
      if (lastEnd && lastStart && lastStart.time && lastEnd.time) {
        lastEnd.durationMs = Math.max(0, lastEnd.time - lastStart.time)
      }
      if (!title) {
        for (let fi = 1; fi < Math.min(frames.length, 21); fi++) {
          const events = frameEvents(fi)
          if (!events) continue
          for (const ev of events) {
            if (ev.type === 'session/title' && typeof ev.data?.title === 'string') {
              title = ev.data.title.trim()
              break
            }
          }
          if (title) break
        }
      }
      fresh.title = title
      fresh.lastSeq = lastSeq
      fresh.lastEventTime = lastEventTime
      fresh.lastTurnStart = lastStart
      fresh.lastTurnEnd = lastEnd
      if (!lastEnd) fresh.lastTurnStart = lastStart
      fresh.maxEndSeq = lastEnd ? lastEnd.seq : -Infinity
      fresh.newEnds = lastEnd ? [lastEnd] : []
      if (!latestBoundary) {
        // A turn can span many frames (long tool calls): fall back to a full
        // decode for this rare session so a running turn is never missed.
        fresh = createViewerState()
        Object.assign(fresh, {
          file: rec.file, dirName: rec.dirName, sessionId: rec.sessionId,
          partial: '', events: [], mtimeMs: st.mtimeMs, dev: st.dev ?? null, ino: st.ino ?? null,
        })
        try {
          const h = JSON.parse(decodeFrame(buf.subarray(frames[0].start, frames[0].end)).trim())
          this._applyEvent(fresh, h)
          for (let fi = 1; fi < frames.length; fi++) {
            const frame = frames[fi]
            const events = frameEvents(fi)
            if (!events) continue
            for (const ev of events) this._applyEvent(fresh, ev)
          }
        } catch {
          fresh.badLine = true
        }
      }
    } else {
      for (const { start, end } of frames) {
        if (start === 0) continue
        if (end > validEnd) break
        try {
          const ev = parseLines(decodeFrame(buf.subarray(start, end)), fresh)
          for (const row of fresh.events) this._applyEvent(fresh, row)
          fresh.events = []
        } catch {
          fresh.badLine = true
          complete = false
          break
        }
      }
    }
    fresh.offset = validEnd
    fresh.baselineReady = true
    const previousEnd = rec.lastTurnEnd
    const isReseed = rec.baselineReady
    Object.assign(rec, fresh)
    // Once a completion has been sent, a retry/parse recovery of the same
    // checkpoint must not replay it. Completed turns also cover multiple JSONL
    // lines; lastTurnEnd is the reliable, at-least-once boundary.
    const ends = rec.newEnds
    rec.newEnds = []
    // 会话在本次启动之后才完成的（哪怕第一次读到它时已经结束）→ 补一条通知
    for (const end of ends) {
      const key = `${rec.sessionId}|${end.turn}|${end.reason}`
      if (rec.depth !== 0 || rec.seeded || this.metadata.isArchived(rec.sessionId) || end.time <= this.scanStartTime) continue
      if (isReseed && previousEnd && end.seq <= previousEnd.seq) continue
      const sentAt = this.notified.get(key) ?? -Infinity
      if (end.time <= sentAt) continue
      this.notified.set(key, end.time)
      completions.push(this._completionOf(rec, end))
    }
    rec.readFailures = 0
    rec.complete = complete
    return true
  }

  _readDelta(rec, st, completions) {
    const buf = readRange(rec.file, 0, st.size)
    // Read from the header so a crash-recovered or rewritten log is never
    // stitched to a prefix that no longer exists. Frames before offset are
    // still decoded: the byte length is the authoritative read cursor.
    const { frames, tornStart, invalidMagic } = scanZstdFrames(buf)
    if (invalidMagic || frames.length === 0) {
      rec.readFailures += 1
      return false
    }
    const validEnd = frames.at(-1).end
    const ends = []
    const fresh = createViewerState()
    Object.assign(fresh, { file: rec.file, dirName: rec.dirName, sessionId: rec.sessionId })
    let complete = true
    for (const { start, end } of frames) {
      if (end > validEnd) { complete = false; break }
      try {
        parseLines(decodeFrame(buf.subarray(start, end)), fresh)
        for (const ev of fresh.events) this._applyEvent(fresh, ev)
        fresh.events.length = 0
      } catch {
        fresh.badLine = true
        complete = false
        break
      }
    }
    if (complete && fresh.lastSeq <= rec.lastSeq) {
      if (fresh.lastSeq === rec.lastSeq && !rec.complete) rec.complete = true
      rec.readFailures = 0
      return false
    }
    // Commit only validated complete frames. Carry the old view's title/cwd
    // when a log only contains an incremental event after a torn header.
    if (fresh.title === '') fresh.title = rec.title
    fresh.cwd = fresh.cwd || rec.cwd
    fresh.depth = fresh.depth || rec.depth
    if (fresh.turnStarts.size === 0 && rec.lastSeq >= 0 && fresh.lastSeq !== rec.lastSeq) {
      fresh.turnStarts = rec.turnStarts; fresh.lastTurnStart = rec.lastTurnStart
      fresh.lastSeq = rec.lastSeq
      fresh.maxEndSeq = rec.maxEndSeq
    }
    fresh.baselineReady = true
    fresh.newEnds = fresh.newEnds.filter((e) => e.seq > rec.maxEndSeq || !rec.complete)
    fresh.complete = complete
    fresh.lastEventTime = Math.max(fresh.lastEventTime, rec.lastEventTime)
    Object.assign(rec, fresh)
    rec.offset = validEnd
    rec.mtimeMs = st.mtimeMs
    rec.dev = st.dev ?? null
    rec.ino = st.ino ?? null
    rec.readFailures = 0
    for (const end of rec.newEnds) {
      const key = `${rec.sessionId}|${end.turn}|${end.reason}`
      if (rec.depth !== 0 || rec.seeded || this.metadata.isArchived(rec.sessionId)) continue
      const sentAt = this.notified.get(key) ?? -Infinity
      if (end.time <= sentAt) continue
      this.notified.set(key, end.time)
      completions.push(this._completionOf(rec, end))
    }
    rec.newEnds = []
    rec.badLine = false
    return true
  }

  scan() {
    const now = this.now()
    this.metadata.refresh()
    const files = listSessionFiles(this.sessionsRoot)
    const seenFiles = new Set()
    const completions = []
    this._statById = new Map()

    for (const { file, dirName } of files) {
      let st
      try {
        st = fs.statSync(file)
      } catch {
        continue
      }
      if (dirName) this._statById.set(bareSessionId(dirName), st.mtimeMs)
      if (st.size > this.maxFileBytes) continue
      seenFiles.add(file)
      let rec = this.tracked.get(file)
      if (!rec) {
        if (now - st.mtimeMs > this.recentWindowMs) continue // 太老的历史会话不追
        rec = this._newRecord(file)
        this.tracked.set(file, rec)
        this._readInitial(rec, st, completions)
        continue
      }
      const sameFile = rec.dev === (st.dev ?? null) && rec.ino === (st.ino ?? null)
      if (sameFile && st.size === rec.offset && st.mtimeMs === rec.mtimeMs && rec.complete) continue
      if (!sameFile || st.size < rec.offset || (st.size === rec.offset && st.mtimeMs !== rec.mtimeMs)) {
        // The writer recovered a torn tail or replaced the file. Reread without
        // duplicating the rows we already recognized; discarded tentative rows
        // whose seq is still above lastSeq remain eligible to complete.
        this._readInitial(rec, st, completions)
        continue
      }
      if (st.size > rec.offset) this._readDelta(rec, st, completions)
    }

    for (const key of [...this.tracked.keys()]) {
      if (!seenFiles.has(key)) this.tracked.delete(key)
    }

    return { snapshot: this.snapshot(now), completions }
  }

  snapshot(now = this.now()) {
    const recByBare = new Map()
    for (const rec of this.tracked.values()) {
      if (!rec.baselineReady || !rec.sessionId) continue
      recByBare.set(bareSessionId(rec.sessionId), rec)
    }

    // 子代理会话：挂到父会话下面，不单独当会话
    const subagents = []
    const childAgg = new Map()
    for (const rec of this.tracked.values()) {
      if (!rec.baselineReady || rec.depth <= 0) continue
      const isRunning = this._isRunning(rec)
      const lastActivityAt = rec.lastEventTime || rec.mtimeMs
      const parentId = rec.parentId || ''
      const parentKey = bareSessionId(parentId)
      subagents.push({
        source: 'dsh',
        sessionId: rec.sessionId,
        parentId: parentId || null,
        title: this.metadata.titleOf(rec.sessionId, rec.title || '') || rec.title || '子代理会话',
        workspace: this.metadata.workspaceOf(parentId || rec.sessionId, rec.cwd),
        workspaceId: this.metadata.workspaceIdOf(parentId || rec.sessionId, rec.cwd),
        cwd: rec.cwd,
        running: isRunning,
        runningSince: isRunning ? rec.lastTurnStart.time || lastActivityAt : null,
        lastActivityAt,
        quietMs: isRunning ? Math.max(0, now - (lastActivityAt || now)) : 0,
      })
      if (parentKey) {
        const agg = childAgg.get(parentKey) || { count: 0, running: 0 }
        agg.count += 1
        if (isRunning) agg.running += 1
        childAgg.set(parentKey, agg)
      }
    }

    const all = []
    const seen = new Set()

    const pushSession = (id, listedWorkspace) => {
      const fullId = withSessionPrefix(id)
      const bare = bareSessionId(id)
      if (!bare || seen.has(bare)) return
      seen.add(bare)
      const rec = recByBare.get(bare)
      if (rec && this.metadata.isArchived(rec.sessionId)) return
      if (!rec && this.metadata.isArchived(fullId)) return
      const lastActivityAt = rec ? (rec.lastEventTime || rec.mtimeMs) : (this._statById.get(bare) || 0)
      const isRunning = Boolean(rec && this._isRunning(rec))
      const ended = rec && rec.lastTurnEnd ? rec.lastTurnEnd : null
      const recentEnd = Boolean(ended && ended.time && now - ended.time <= this.completedWindowMs)
      const status = isRunning ? 'running' : recentEnd ? 'completed' : 'idle'
      const item = {
        source: 'dsh',
        sessionId: rec ? rec.sessionId : fullId,
        title: this.metadata.titleOf(fullId, rec ? rec.title || '' : '') || '未命名会话',
        workspace: this.metadata.workspaceOf(fullId, rec ? rec.cwd : '') || listedWorkspace || '',
        workspaceId: this.metadata.workspaceIdOf(fullId, rec ? rec.cwd : '') || (listedWorkspace ? 'name:' + listedWorkspace : ''),
        cwd: rec ? rec.cwd : '',
        status,
        lastActivityAt,
      }
      if (isRunning) {
        item.runningSince = rec.lastTurnStart.time || lastActivityAt
        item.quietMs = Math.max(0, now - (lastActivityAt || now))
      }
      if (ended) {
        item.endedAt = ended.time
        item.durationMs = ended.durationMs
        item.reason = ended.reason
        item.turn = ended.turn
      }
      const agg = childAgg.get(bare)
      if (agg) {
        item.childrenCount = agg.count
        item.runningChildren = agg.running
      }
      all.push(item)
    }

    // 1) WebUI 侧栏里所有未归档会话（workspace.json 的顺序）
    for (const listed of this.metadata.listWorkspaceSessions()) pushSession(listed.sessionId, listed.workspace)
    // 2) 已追踪但还没写进 workspace 的顶层会话（例如刚创建正在跑）
    for (const rec of this.tracked.values()) {
      if (!rec.baselineReady || rec.depth !== 0 || !rec.sessionId) continue
      if (!this.metadata.isArchived(rec.sessionId)) pushSession(rec.sessionId, '')
    }

    all.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))

    const running = all
      .filter((item) => item.status === 'running')
      .map((item) => ({ ...item, runningSeq: undefined }))
      .sort((a, b) => a.runningSince - b.runningSince)
    const completed = all
      .filter((item) => item.status === 'completed')
      .sort((a, b) => b.endedAt - a.endedAt)
    subagents.sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || b.lastActivityAt - a.lastActivityAt)

    return {
      updatedAt: now,
      sessionsRoot: this.sessionsRoot,
      running,
      completed,
      all,
      subagents,
    }
  }
}

export function emptySnapshot(sessionsRoot, error) {
  return { updatedAt: Date.now(), sessionsRoot: sessionsRoot || null, running: [], completed: [], error: error || null }
}
