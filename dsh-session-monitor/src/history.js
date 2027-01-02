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
import { codexDialogFromRecord, codexProgressFromRecords, listCodexFiles } from './codex.js'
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

export function findCodexFile(rootDir, sessionId) {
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

function frameEndAt(buf, start) {
  let offset = start
  if (offset + 4 > buf.length) return -1
  if (buf.readUInt32LE(offset) !== 0xfd2fb528) return -1
  offset += 4
  if (offset >= buf.length) return -1
  const descriptor = buf[offset++]
  if ((descriptor & 0x18) !== 0 || (descriptor & 3) === 3) return -1
  const sizeFlag = descriptor >>> 6
  const single = (descriptor & 0x20) !== 0
  const checksum = (descriptor & 0x04) !== 0
  const contentSizeBytes = sizeFlag === 0 ? (single ? 1 : 0) : 1 << sizeFlag
  offset += (single ? 0 : 1) + contentSizeBytes
  if (offset > buf.length) return -1
  for (;;) {
    if (offset + 3 > buf.length) return -1
    const block = buf.readUIntLE(offset, 3)
    offset += 3
    const type = (block >>> 1) & 3
    const length = type === 1 ? 1 : block >>> 3
    if (type === 3 || offset + length > buf.length) return -1
    offset += length
    if (block & 1) break
  }
  offset += checksum ? 4 : 0
  if (offset > buf.length) return -1
  return offset
}

/** 从任意字节偏移开始找 zstd 帧（尾部切片可能从帧中间开始）。 */
function scanFramesTolerant(buf) {
  const frames = []
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  let pos = 0
  while (pos + 4 <= buf.length) {
    const idx = buf.indexOf(magic, pos)
    if (idx < 0) break
    const end = frameEndAt(buf, idx)
    if (end > idx) {
      frames.push({ start: idx, end })
      pos = end
    } else {
      pos = idx + 1
    }
  }
  return frames
}

function readFileRange(file, start, end) {
  const length = Math.max(0, end - start)
  const buf = Buffer.alloc(length)
  const fd = fs.openSync(file, 'r')
  try {
    let read = 0
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, start + read)
      if (n <= 0) break
      read += n
    }
    return buf.subarray(0, read)
  } finally {
    fs.closeSync(fd)
  }
}

function dshKindLabel(reason) {
  if (reason === 'completed') return '已完成'
  if (reason === 'error') return '出错'
  if (reason === 'aborted' || reason === 'interrupted') return '已中断'
  return '已结束'
}

export function emptyProgress(now = Date.now()) {
  return {
    running: false,
    activity: 'idle',
    label: '空闲',
    detail: '',
    turn: null,
    step: null,
    steps: 0,
    toolCalls: 0,
    runningSince: 0,
    turnStartedAt: 0,
    lastEndReason: '',
    pendingTool: null,
    lastTool: null,
    lastAssistant: null,
    lastUserAt: 0,
    lastEventAt: 0,
    lastEventType: '',
    quietMs: 0,
    elapsedMs: 0,
  }
}

/**
 * 从按时间升序的 DSH 事件里汇总「对面正在做什么」：当前回合/步骤/待完成的工具调用/最后的助手文字。
 * 只用事件类型与时间，不把正文带出去（lastAssistant.textPreview 仅供手机显示最新一段）。
 */
export function dshProgressFromEvents(events, now = Date.now()) {
  const progress = emptyProgress(now)
  let lastTurnStart = null
  let lastTurnEnd = null
  let currentStep = null
  const stepsSeen = new Set()
  let toolCalls = 0
  const pending = new Map()
  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object') continue
    const time = Number.isFinite(ev.time) ? ev.time : 0
    const seq = Number.isFinite(ev.seq) ? ev.seq : null
    const type = ev.type || ''
    if (time >= progress.lastEventAt) {
      progress.lastEventAt = time
      progress.lastEventType = type
    }
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    if (type === 'turn/start') {
      lastTurnStart = { seq, time, turn: data.turn }
      pending.clear()
      stepsSeen.clear()
      toolCalls = 0
      currentStep = null
      progress.lastTool = null
      progress.lastAssistant = null
      continue
    }
    if (type === 'turn/end') {
      lastTurnEnd = { seq, time, reason: typeof data.reason?.kind === 'string' ? data.reason.kind : 'unknown' }
      currentStep = null
      continue
    }
    if (type === 'step/start') {
      currentStep = { turn: data.turn, step: data.step, startedAt: time }
      if (data.step !== undefined) stepsSeen.add(data.step)
      continue
    }
    if (type === 'step/end') {
      if (currentStep && (data.step === undefined || currentStep.step === data.step)) currentStep = null
      continue
    }
    if (type === 'tool/call') {
      const callId = data.callId || data.id || `call-${pending.size}`
      const args = typeof data.arguments === 'string'
        ? data.arguments
        : JSON.stringify(data.arguments ?? '')
      pending.set(callId, {
        name: data.name || '工具',
        startedAt: time,
        argsPreview: String(args || '').replace(/\s+/g, ' ').slice(0, 160),
      })
      toolCalls += 1
      continue
    }
    if (type === 'tool/result') {
      const callId = data.message?.toolCallId || data.toolCallId || data.callId || ''
      const call = pending.get(callId)
      if (call) {
        pending.delete(callId)
        progress.lastTool = {
          name: call.name,
          startedAt: call.startedAt,
          finishedAt: time,
          durationMs: Math.max(0, time - call.startedAt),
        }
      }
      continue
    }
    if (type === 'assistant/message') {
      if (ev.surfaceOp !== undefined && ev.surfaceOp !== 'append') continue
      const message = data.message && typeof data.message === 'object' ? data.message : data
      const blocks = Array.isArray(message.content) ? message.content : []
      let text = ''
      let hasToolCalls = false
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') text += block.text
        if (block.type === 'tool-call') hasToolCalls = true
      }
      progress.lastAssistant = {
        at: time,
        textPreview: text.slice(0, 600),
        hasText: text.trim().length > 0,
        hasToolCalls,
      }
      continue
    }
    if (type === 'user/message') {
      const source = data.source && typeof data.source === 'object' ? data.source : null
      if (!source || !source.kind || source.kind === 'user' || source.kind === 'user-rpc') {
        if (time) progress.lastUserAt = time
      }
    }
  }
  const running = Boolean(lastTurnStart && (!lastTurnEnd || (lastTurnStart.seq !== null && lastTurnEnd.seq !== null ? lastTurnStart.seq > lastTurnEnd.seq : lastTurnStart.time > lastTurnEnd.time)))
  const pendingTool = pending.size ? [...pending.values()][pending.size - 1] : null
  progress.running = running
  progress.turn = lastTurnStart ? lastTurnStart.turn ?? null : null
  progress.step = currentStep ? currentStep.step ?? null : null
  progress.steps = stepsSeen.size
  progress.toolCalls = toolCalls
  progress.turnStartedAt = lastTurnStart ? lastTurnStart.time || 0 : 0
  progress.runningSince = progress.turnStartedAt
  progress.lastEndReason = lastTurnEnd ? lastTurnEnd.reason : ''
  progress.pendingTool = running ? pendingTool : null
  progress.quietMs = Math.max(0, now - (progress.lastEventAt || now))
  progress.elapsedMs = running && progress.turnStartedAt ? Math.max(0, now - progress.turnStartedAt) : 0
  if (running) {
    if (pendingTool) {
      progress.activity = 'tool'
      progress.label = `正在调用工具 ${pendingTool.name}…`
      progress.detail = pendingTool.argsPreview
    } else if (currentStep) {
      progress.activity = 'generating'
      progress.label = `正在生成回复…（第 ${currentStep.step ?? '?'} 步）`
      const last = progress.lastAssistant
      progress.detail = last && last.hasText && last.at && last.at >= currentStep.startedAt ? '' : ''
    } else if (progress.lastTool) {
      progress.activity = 'thinking'
      progress.label = `工具 ${progress.lastTool.name} 已返回，整理下一步…`
      progress.detail = `用时 ${(Math.round(progress.lastTool.durationMs / 100) / 10)} 秒`
    } else if (progress.lastAssistant && progress.lastAssistant.hasToolCalls) {
      progress.activity = 'thinking'
      progress.label = '整理下一步…'
    } else {
      progress.activity = 'thinking'
      progress.label = '正在思考…'
    }
  } else if (progress.lastEndReason) {
    progress.activity = 'idle'
    progress.label = dshKindLabel(progress.lastEndReason)
  } else {
    progress.activity = 'idle'
    progress.label = '空闲'
  }
  return progress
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

/** Only durable file attachment metadata; never returns local storage paths. */
export function dshFilesFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return []
  const out = []
  const seen = new Set()
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || block.type !== 'file') continue
    const attachment = block.attachment && typeof block.attachment === 'object' ? block.attachment : null
    if (!attachment) continue
    const id = typeof attachment.attachmentId === 'string' ? attachment.attachmentId : ''
    if (!/^sha256:[0-9a-f]{64}$/i.test(id) || seen.has(id)) continue
    const name = typeof attachment.name === 'string' && attachment.name.trim() ? attachment.name.split(/[\\/]/).pop().trim() : id.slice(7, 19)
    const bytes = Number.isFinite(attachment.bytes) ? Math.max(0, attachment.bytes) : 0
    seen.add(id)
    out.push({ attachmentId: id.toLowerCase(), name, bytes })
  }
  return out
}

/** Durable image attachment metadata (stored under attachments/v1/objects). */
export function dshImagesFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return []
  const out = []
  const seen = new Set()
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || block.type !== 'image') continue
    const attachment = block.attachment && typeof block.attachment === 'object' ? block.attachment : null
    if (!attachment) continue
    const id = typeof attachment.attachmentId === 'string' ? attachment.attachmentId : ''
    if (!/^sha256:[0-9a-f]{64}$/i.test(id) || seen.has(id)) continue
    const name = typeof attachment.name === 'string' && attachment.name.trim()
      ? attachment.name.split(/[\\/]/).pop().trim()
      : `image-${id.slice(7, 15)}`
    const bytes = Number.isFinite(attachment.bytes) ? Math.max(0, attachment.bytes) : 0
    const width = Number.isFinite(attachment.width) ? Math.max(0, attachment.width) : 0
    const height = Number.isFinite(attachment.height) ? Math.max(0, attachment.height) : 0
    const mediaType = typeof attachment.mediaType === 'string' ? attachment.mediaType : ''
    seen.add(id)
    out.push({ attachmentId: id.toLowerCase(), name, bytes, width, height, mediaType, kind: 'image' })
  }
  return out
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
    const blocks = data.content ?? data.message?.content
    const text = dshTextFromBlocks(blocks)
    const files = dshFilesFromBlocks(blocks)
    const images = dshImagesFromBlocks(blocks)
    if (!text && files.length === 0 && images.length === 0) return null
    return {
      role: 'user',
      text: text.slice(0, MAX_MESSAGE_CHARS),
      ...(files.length ? { files } : {}),
      ...(images.length ? { images } : {}),
      at,
      seq: Number.isFinite(ev.seq) ? ev.seq : null,
      id: `dsh:${ev.seq ?? ''}`,
      msgId: typeof data.id === 'string' ? data.id : null,
      rpcId: source && typeof source.rpcId === 'string' ? source.rpcId : null,
    }
  }
  if (ev.type === 'assistant/message') {
    // 被替换/压缩的 assistant 表面消息不属于当前 WebUI 对话
    if (ev.surfaceOp !== undefined && ev.surfaceOp !== 'append') return null
    const message = data.message && typeof data.message === 'object' ? data.message : data
    const text = dshTextFromBlocks(message.content)
    const files = dshFilesFromBlocks(message.content)
    const images = dshImagesFromBlocks(message.content)
    if (!text && files.length === 0 && images.length === 0) return null
    const messageId = typeof data.id === 'string' ? data.id : (typeof message.id === 'string' ? message.id : null)
    return {
      role: 'assistant',
      text: text.slice(0, MAX_MESSAGE_CHARS),
      ...(files.length ? { files } : {}),
      ...(images.length ? { images } : {}),
      at,
      seq: Number.isFinite(ev.seq) ? ev.seq : null,
      id: `dsh:${ev.seq ?? ''}`,
      msgId: messageId,
      rpcId: null,
    }
  }
  return null
}

/**
 * Read the last `limit` dialog messages from a DSH v4 zstd log.
 * Frames are inspected newest-first, so older tool-heavy frames need not be
 * decompressed once enough dialog has been collected.
 */
export function readDshDialog(file, { limit = DEFAULT_LIMIT, maxBytes = MAX_HISTORY_BYTES, beforeSeq = null, now = Date.now() } = {}) {
  limit = clampLimit(limit)
  const st = fs.statSync(file)
  let buf
  let truncated = false
  if (st.size > maxBytes) {
    buf = readFileRange(file, st.size - maxBytes, st.size)
    truncated = true
  } else {
    buf = fs.readFileSync(file)
  }
  let frames = scanZstdFrames(buf).frames
  if (frames.length === 0) frames = scanFramesTolerant(buf)
  if (frames.length === 0) return { messages: [], truncated, title: '', total: 0, progress: emptyProgress(now) }
  let title = ''
  let cwd = ''
  if (!truncated) {
    try {
      const header = JSON.parse(decodeFrame(buf.subarray(frames[0].start, frames[0].end)).trim())
      if (typeof header.cwd === 'string') cwd = header.cwd
    } catch {
      /* header unreadable: title/workspace can still come from cache */
    }
  }
  const cutoff = Number.isFinite(Number(beforeSeq)) && beforeSeq !== null && beforeSeq !== '' ? Number(beforeSeq) : Infinity
  let hasMore = false
  const collected = []
  // 最近 600 条事件（时间升序）用于计算实时进展
  const tailChunks = []
  let tailCount = 0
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
    if (tailCount < 600) {
      tailChunks.push(events)
      tailCount += events.length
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
  const tailEvents = []
  for (let i = tailChunks.length - 1; i >= 0; i--) {
    for (const ev of tailChunks[i]) tailEvents.push(ev)
  }
  const progress = dshProgressFromEvents(tailEvents, now)
  collected.reverse()
  return { messages: collected, hasMore, truncated, title, cwd, total: collected.length, oldestSeq: collected.length ? collected[0].seq : null, progress }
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
    const pending = metadata.inboxOf(sessionId)
    return {
      ok: true,
      source: 'dsh',
      sessionId,
      messages: result.messages,
      pending,
      progress: result.progress,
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
    const head = buf.subarray(0, read)
    let text
    let base
    if (start > 0) {
      // 跳过尾部窗口开头半行；游标用绝对字节偏移，追加/截断后同一条消息的编号不变
      const nlByte = head.indexOf(0x0a)
      if (nlByte >= 0) {
        text = head.subarray(nlByte + 1).toString('utf8')
        base = start + nlByte + 1
      } else {
        text = ''
        base = size
      }
    } else {
      text = head.toString('utf8')
      base = 0
    }
    const messages = []
    const records = []
    let title = ''
    let byteOffset = base
    for (const raw of text.split('\n')) {
      const lineStart = byteOffset
      byteOffset += Buffer.byteLength(raw, 'utf8') + 1
      if (!raw.trim()) continue
      let record
      try {
        record = JSON.parse(raw)
      } catch {
        continue
      }
      records.push(record)
      if (record.type === 'session_meta' && !title) {
        // Title normally comes from the first user message; session_meta has no title.
      }
      const msg = codexDialogFromRecord(record)
      if (msg) {
        if (!title && msg.role === 'user') title = msg.text.replace(/\s+/g, ' ').slice(0, 60)
        const stableId = msg.msgId ? `codex:${msg.msgId}` : `codex:off:${lineStart}`
        messages.push({
          role: msg.role,
          text: msg.text.slice(0, MAX_MESSAGE_CHARS),
          at: msg.at,
          seq: lineStart,
          id: stableId,
          msgId: msg.msgId || null,
          rpcId: null,
        })
      }
    }
    const cutoff = Number.isFinite(Number(before)) && before !== null && before !== '' ? Number(before) : Infinity
    const candidates = messages.filter((m) => m.seq < cutoff)
    const bounded = candidates.slice(-clampLimit(limit))
    const progress = codexProgressFromRecords(records.slice(-800))
    return {
      ok: true,
      source: 'codex',
      sessionId,
      messages: bounded,
      pending: [],
      progress,
      title,
      workspace: '',
      total: messages.length,
      hasMore: candidates.length > bounded.length,
      oldestSeq: bounded.length ? bounded[0].seq : null,
      truncated: start > 0,
    }
  } catch (error) {
    return { ok: false, code: 'HISTORY_READ_FAILED', error: error && error.message ? error.message : String(error) }
  }
}

/* ---------------- 会话内文件引用 / 下载通道 ---------------- */

const FILE_REF_CACHE = new Map()
const MAX_FILE_REF_SCAN_BYTES = 128 * 1024 * 1024

function pathKey(value) {
  try {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  } catch {
    return ''
  }
}

function normalizeLinkTarget(raw) {
  let target = String(raw || '').trim()
  if (!target) return ''
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim()
  if (!target || target.startsWith('#') || /^(https?:|mailto:|tel:|data:)/i.test(target)) return ''
  if (/^file:/i.test(target)) {
    try {
      const url = new URL(target)
      target = decodeURIComponent(url.pathname)
      if (/^\/[A-Za-z]:/.test(target)) target = target.slice(1)
    } catch {
      return ''
    }
  } else {
    try {
      if (/%[0-9A-Fa-f]{2}/.test(target)) target = decodeURIComponent(target)
    } catch {
      /* 保留原文 */
    }
  }
  // 去掉系统约定的 #L24 / #L24-L30 行号锚点（只去掉不含路径分隔符的尾部片段）
  const hash = target.lastIndexOf('#')
  if (hash > 0) {
    const after = target.slice(hash + 1)
    if (!/[\\/]/.test(after)) target = target.slice(0, hash)
  }
  // Windows 盘符路径里的 / 统一成 \，其它交给 path.resolve
  if (/^[A-Za-z]:[\\/]/.test(target)) target = target.replace(/\//g, '\\')
  try {
    if (!path.isAbsolute(target)) return ''
    return path.resolve(target)
  } catch {
    return ''
  }
}

/** 从一段 Markdown 文本里取出本地文件链接（http/mailto 等外链跳过）。 */
export function extractLocalFileLinks(text) {
  const out = new Set()
  if (typeof text !== 'string' || !text) return []
  const re = /!?\[[^\]\n]{0,300}\]\(\s*<?([^)\n>]+)>?\s*\)/g
  let match
  while ((match = re.exec(text)) !== null) {
    const normalized = normalizeLinkTarget(match[1])
    if (normalized) out.add(normalized)
  }
  return [...out]
}

function collectDshFileRefs(file) {
  let st
  try { st = fs.statSync(file) } catch { return null }
  const key = `${file}|${st.size}|${st.mtimeMs}`
  if (FILE_REF_CACHE.has(key)) return FILE_REF_CACHE.get(key)
  const result = { paths: new Set(), attachments: new Map() }
  if (st.size > MAX_FILE_REF_SCAN_BYTES) return result
  let buf
  try { buf = fs.readFileSync(file) } catch { return result }
  let frames = scanZstdFrames(buf).frames
  if (frames.length === 0) frames = scanFramesTolerant(buf)
  for (const frame of frames) {
    let text
    try { text = decodeFrame(buf.subarray(frame.start, frame.end)) } catch { continue }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue
      const msg = dshDialogFromEvent(ev)
      if (!msg) continue
      for (const f of msg.files || []) result.attachments.set(f.attachmentId, f)
      for (const img of msg.images || []) result.attachments.set(img.attachmentId, img)
      for (const p of extractLocalFileLinks(msg.text)) result.paths.add(pathKey(p))
    }
  }
  if (FILE_REF_CACHE.size > 24) FILE_REF_CACHE.delete(FILE_REF_CACHE.keys().next().value)
  FILE_REF_CACHE.set(key, result)
  return result
}

function collectCodexFileRefs(codexRoot, sessionId) {
  const file = findCodexFile(codexRoot, sessionId)
  if (!file) return null
  let st
  try { st = fs.statSync(file) } catch { return null }
  const key = `codex|${file}|${st.size}|${st.mtimeMs}`
  if (FILE_REF_CACHE.has(key)) return FILE_REF_CACHE.get(key)
  const result = { paths: new Set(), attachments: new Map() }
  try {
    const size = st.size
    const start = Math.max(0, size - MAX_FILE_REF_SCAN_BYTES)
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
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      const msg = codexDialogFromRecord(record)
      if (!msg) continue
      for (const p of extractLocalFileLinks(msg.text)) result.paths.add(pathKey(p))
    }
  } catch {
    /* 空引用集合 */
  }
  if (FILE_REF_CACHE.size > 24) FILE_REF_CACHE.delete(FILE_REF_CACHE.keys().next().value)
  FILE_REF_CACHE.set(key, result)
  return result
}

/**
 * 解析一个下载请求：只允许下载“本会话对话里真实出现过的文件”（附件或 Markdown 本地链接），
 * 不接受任意路径，避免设备凭据变成整台电脑的文件读取器。
 */
export function resolveSessionFile({ source, sessionsRoot, codexRoot, sessionId, attachmentId, filePath } = {}) {
  if (source === 'codex') {
    if (attachmentId) return { ok: false, code: 'FILE_NOT_REFERENCED', error: 'Codex 会话没有附件文件' }
    const refs = collectCodexFileRefs(codexRoot, sessionId)
    if (!refs) return { ok: false, code: 'SESSION_NOT_FOUND', error: 'Codex 会话不存在' }
    const requested = normalizeLinkTarget(filePath)
    if (!requested || !refs.paths.has(pathKey(requested))) {
      return { ok: false, code: 'FILE_NOT_REFERENCED', error: '该文件不在本会话对话中' }
    }
    try {
      const st = fs.statSync(requested)
      if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', error: '目标不是文件' }
      return { ok: true, path: requested, name: path.basename(requested), bytes: st.size }
    } catch {
      return { ok: false, code: 'FILE_NOT_FOUND', error: '文件不存在或不可读' }
    }
  }
  if (source !== 'dsh' && source) return { ok: false, code: 'UNKNOWN_SOURCE', error: '未知的会话来源' }
  const found = findDshSessionFile(sessionsRoot, sessionId)
  if (!found) return { ok: false, code: 'SESSION_NOT_FOUND', error: 'DSH 会话不存在' }
  const refs = collectDshFileRefs(found.file)
  if (!refs) return { ok: false, code: 'SESSION_NOT_FOUND', error: 'DSH 会话不可读' }
  if (attachmentId) {
    const id = String(attachmentId).toLowerCase()
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) return { ok: false, code: 'INVALID_ATTACHMENT', error: '附件编号不合法' }
    const info = refs.attachments.get(id)
    if (!info) return { ok: false, code: 'FILE_NOT_REFERENCED', error: '该附件不属于本会话' }
    const hex = id.slice(7)
    const dshHome = dshHomeFromSessionsRoot(sessionsRoot)
    const candidates = info.kind === 'image'
      ? [path.join(dshHome, 'attachments', 'v1', 'objects', hex.slice(0, 2), hex)]
      : [
          path.join(dshHome, 'attachments', 'v1', 'file-objects', hex.slice(0, 2), hex),
          path.join(dshHome, 'attachments', 'v1', 'files', hex.slice(0, 2), hex, info.name),
        ]
    for (const candidate of candidates) {
      try {
        const st = fs.statSync(candidate)
        if (!st.isFile()) continue
        return {
          ok: true,
          path: candidate,
          name: info.name || path.basename(candidate),
          bytes: st.size,
          attachmentId: id,
          kind: info.kind || 'file',
        }
      } catch {
        /* 下一个候选 */
      }
    }
    return { ok: false, code: 'FILE_NOT_FOUND', error: '附件文件不存在或尚未落盘' }
  }
  const requested = normalizeLinkTarget(filePath)
  if (!requested) return { ok: false, code: 'INVALID_PATH', error: '文件路径不合法' }
  if (!refs.paths.has(pathKey(requested))) {
    return { ok: false, code: 'FILE_NOT_REFERENCED', error: '该文件不在本会话对话中，不能下载' }
  }
  try {
    const st = fs.statSync(requested)
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', error: '目标不是文件' }
    return { ok: true, path: requested, name: path.basename(requested), bytes: st.size }
  } catch {
    return { ok: false, code: 'FILE_NOT_FOUND', error: '文件不存在或不可读' }
  }
}

export function readHistory({ source, sessionsRoot, codexRoot, sessionId, limit, before }) {
  if (source === 'codex') return readCodexHistory({ codexRoot, sessionId, limit, before })
  if (source === 'dsh' || !source) return readDshHistory({ sessionsRoot, sessionId, limit, before })
  return { ok: false, code: 'UNKNOWN_SOURCE', error: '未知的会话来源' }
}
