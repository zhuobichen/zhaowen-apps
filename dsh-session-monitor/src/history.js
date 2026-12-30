/**
 * 手机端会话历史：只返回“人说的话 + 助手最终文字回答”。
 *
 * 明确排除：工具调用、工具结果、推理/思考过程、技能与系统上下文注入、
 * 文件/图片块、子代理记录。历史读取按需进行，不进入状态轮询。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { listSessionFiles, scanZstdFrames, LOG_FILE_NAME } from './monitor.js'
import { codexDialogFromRecord, listCodexFiles } from './codex.js'
import { DshMetadata, dshHomeFromSessionsRoot } from './dsh-meta.js'

export const MAX_HISTORY_BYTES = 64 * 1024 * 1024
const DEFAULT_LIMIT = 60
const MAX_MESSAGE_CHARS = 20000

function clampLimit(value, fallback = DEFAULT_LIMIT) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(120, Math.floor(n)))
}

/** Find a DSH session's current-generation log by session id (never accepts a path). */
export function findDshSessionFile(sessionsRoot, sessionId) {
  if (!sessionsRoot) return null
  const safe = String(sessionId || '')
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,160}$/.test(safe)) return null
  const names = [safe, `session-${safe}`]
  let wsEntries
  try {
    wsEntries = fs.readdirSync(sessionsRoot, { withFileTypes: true })
  } catch {
    return null
  }
  for (const ws of wsEntries) {
    if (!ws.isDirectory()) continue
    for (const name of names) {
      const file = path.join(sessionsRoot, ws.name, name, LOG_FILE_NAME)
      try {
        if (fs.statSync(file).isFile()) return { file, dirName: name }
      } catch {
        /* next */
      }
    }
  }
  // Some imports have a directory name that is an encoded id; fall back to
  // a bounded scan of headers only if the path lookup misses.
  for (const entry of listSessionFiles(sessionsRoot)) {
    try {
      const buf = fs.readFileSync(entry.file)
      const { frames } = scanZstdFrames(buf)
      if (frames.length === 0) continue
      const text = decodeFrame(buf.subarray(frames[0].start, frames[0].end)).trim()
      const header = JSON.parse(text)
      if (header.id === safe || header.id === `session-${safe}` || entry.dirName === safe || entry.dirName === `session-${safe}`) {
        return { file: entry.file, dirName: entry.dirName }
      }
    } catch {
      /* ignore damaged/unreadable candidate */
    }
  }
  return null
}

function findCodexFile(rootDir, sessionId) {
  const safe = String(sessionId || '')
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,160}$/.test(safe)) return null
  const files = listCodexFiles(rootDir)
  for (const entry of files) {
    if (entry.file.toLowerCase().includes(safe.toLowerCase())) return entry.file
  }
  for (const entry of files) {
    try {
      const fd = fs.openSync(entry.file, 'r')
      const buf = Buffer.alloc(64 * 1024)
      const n = fs.readSync(fd, buf, 0, buf.length, 0)
      fs.closeSync(fd)
      const firstLine = buf.subarray(0, n).toString('utf8').split('\n')[0]
      const record = JSON.parse(firstLine)
      if (record.type === 'session_meta' && (record.payload?.id === safe || record.payload?.session_id === safe)) return entry.file
    } catch {
      /* ignore */
    }
  }
  return null
}

function decodeFrame(buf) {
  try {
    return zlib.zstdDecompressSync(buf).toString('utf8')
  } catch {
    return zlib.zstdDecompressSync(buf, { finishFlush: zlib.constants.ZSTD_e_flush }).toString('utf8')
  }
}

/** Blocks of type "text" only; all tool/reasoning/file blocks are discarded. */
export function dshTextFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const out = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type !== 'text') continue
    if (typeof block.text === 'string' && block.text !== '') out.push(block.text)
  }
  return out.join('\n').trim()
}

/**
 * Extract a dialog message from a DSH event; null for everything except
 * ordinary user text and final assistant text.
 */
export function dshDialogFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return null
  const data = ev.data && typeof ev.data === 'object' ? ev.data : null
  if (!data) return null
  const at = Number.isFinite(ev.time) ? ev.time : 0
  if (ev.type === 'user/message') {
    const source = data.source && typeof data.source === 'object' ? data.source : null
    // DSH injects skills/time/context as user/message with other source kinds.
    // Only real human input (including prompts relayed via the bridge) counts.
    if (source && source.kind !== 'user') return null
    const text = dshTextFromBlocks(data.content ?? data.message?.content)
    if (!text) return null
    return { role: 'user', text: text.slice(0, MAX_MESSAGE_CHARS), at, seq: Number.isFinite(ev.seq) ? ev.seq : null, id: `dsh:${ev.seq ?? ''}` }
  }
  if (ev.type === 'assistant/message') {
    // 被替换/压缩的 assistant 表面消息不属于当前 WebUI 对话
    if (ev.surfaceOp !== undefined && ev.surfaceOp !== 'append') return null
    const message = data.message && typeof data.message === 'object' ? data.message : data
    const text = dshTextFromBlocks(message.content)
    if (!text) return null
    return { role: 'assistant', text: text.slice(0, MAX_MESSAGE_CHARS), at, seq: Number.isFinite(ev.seq) ? ev.seq : null, id: `dsh:${ev.seq ?? ''}` }
  }
  return null
}

/**
 * Read the last `limit` dialog messages from a DSH v4 zstd log.
 * Frames are inspected newest-first, so older tool-heavy frames need not be
 * decompressed once enough dialog has been collected.
 */
export function readDshDialog(file, { limit = DEFAULT_LIMIT, maxBytes = MAX_HISTORY_BYTES, beforeSeq = null } = {}) {
  limit = clampLimit(limit)
  const st = fs.statSync(file)
  if (st.size > maxBytes) return { messages: [], truncated: true, title: '', total: 0 }
  const buf = fs.readFileSync(file)
  const { frames } = scanZstdFrames(buf)
  if (frames.length === 0) return { messages: [], truncated: false, title: '', total: 0 }
  let title = ''
  let cwd = ''
  try {
    const header = JSON.parse(decodeFrame(buf.subarray(frames[0].start, frames[0].end)).trim())
    if (typeof header.cwd === 'string') cwd = header.cwd
  } catch {
    /* header unreadable: title/workspace can still come from cache */
  }
  const cutoff = Number.isFinite(Number(beforeSeq)) && beforeSeq !== null && beforeSeq !== '' ? Number(beforeSeq) : Infinity
  let hasMore = false
  const collected = []
  outer: for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i]
    let text
    try {
      text = decodeFrame(buf.subarray(frame.start, frame.end))
    } catch {
      continue
    }
    const events = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const ev = JSON.parse(line)
        if (ev && typeof ev === 'object') events.push(ev)
      } catch {
        /* ignore malformed line */
      }
    }
    for (let j = events.length - 1; j >= 0; j--) {
      const ev = events[j]
      if (!title && ev.type === 'session/title' && typeof ev.data?.title === 'string') title = ev.data.title.trim()
      const msg = dshDialogFromEvent(ev)
      if (!msg) continue
      if (msg.seq === null || msg.seq >= cutoff) continue
      if (collected.length >= limit) {
        hasMore = true
        break outer
      }
      collected.push(msg)
    }
  }
  collected.reverse()
  return { messages: collected, hasMore, truncated: false, title, cwd, total: collected.length, oldestSeq: collected.length ? collected[0].seq : null }
}

export function readDshHistory({ sessionsRoot, sessionId, limit, before } = {}) {
  const found = findDshSessionFile(sessionsRoot, sessionId)
  if (!found) return { ok: false, code: 'SESSION_NOT_FOUND', error: 'DSH 会话不存在或目录不可读' }
  try {
    const result = readDshDialog(found.file, { limit, beforeSeq: before })
    const metadata = new DshMetadata({ dshHome: dshHomeFromSessionsRoot(sessionsRoot) })
    metadata.refresh()
    const title = metadata.titleOf(sessionId, result.title || '')
    const workspace = metadata.workspaceOf(sessionId, result.cwd || '')
    return {
      ok: true,
      source: 'dsh',
      sessionId,
      messages: result.messages,
      title,
      workspace,
      total: result.total,
      hasMore: result.hasMore,
      oldestSeq: result.oldestSeq,
      truncated: result.truncated,
    }
  } catch (error) {
    return { ok: false, code: 'HISTORY_READ_FAILED', error: error && error.message ? error.message : String(error) }
  }
}

export function readCodexHistory({ codexRoot, sessionId, limit, before } = {}) {
  const file = findCodexFile(codexRoot, sessionId)
  if (!file) return { ok: false, code: 'SESSION_NOT_FOUND', error: 'Codex 会话不存在或尚未落盘' }
  try {
    // Use the same extraction rules as the scanner, but read only dialog lines.
    const size = fs.statSync(file).size
    const maxBytes = MAX_HISTORY_BYTES
    const start = Math.max(0, size - maxBytes)
    const fd = fs.openSync(file, 'r')
    const length = size - start
    const buf = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, start + read)
      if (n <= 0) break
      read += n
    }
    fs.closeSync(fd)
    let text = buf.subarray(0, read).toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    const messages = []
    let title = ''
    let lineNo = 0
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue
      lineNo++
      let record
      try {
        record = JSON.parse(raw)
      } catch {
        continue
      }
      if (record.type === 'session_meta' && !title) {
        // Title normally comes from the first user message; session_meta has no title.
      }
      const msg = codexDialogFromRecord(record)
      if (msg) {
        if (!title && msg.role === 'user') title = msg.text.replace(/\s+/g, ' ').slice(0, 60)
        messages.push({ role: msg.role, text: msg.text.slice(0, MAX_MESSAGE_CHARS), at: msg.at, seq: lineNo, id: 'codex:' + lineNo })
      }
    }
    const cutoff = Number.isFinite(Number(before)) && before !== null && before !== '' ? Number(before) : Infinity
    const candidates = messages.filter((m) => m.seq < cutoff)
    const bounded = candidates.slice(-clampLimit(limit))
    return { ok: true, source: 'codex', sessionId, messages: bounded, title, workspace: '', total: messages.length, hasMore: candidates.length > bounded.length, oldestSeq: bounded.length ? bounded[0].seq : null, truncated: start > 0 }
  } catch (error) {
    return { ok: false, code: 'HISTORY_READ_FAILED', error: error && error.message ? error.message : String(error) }
  }
}

export function readHistory({ source, sessionsRoot, codexRoot, sessionId, limit, before }) {
  if (source === 'codex') return readCodexHistory({ codexRoot, sessionId, limit, before })
  if (source === 'dsh' || !source) return readDshHistory({ sessionsRoot, sessionId, limit, before })
  return { ok: false, code: 'UNKNOWN_SOURCE', error: '未知的会话来源' }
}
