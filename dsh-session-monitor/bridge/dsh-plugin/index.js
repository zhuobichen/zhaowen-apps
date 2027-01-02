/**
 * DSH 会话监视器发送桥（Host 插件，无界面）。
 *
 * 为什么需要它：DSH 的会话控制器只存在于正在运行的 web/宿主进程里。
 * 从手机发消息必须进入这个进程调用 sessionController.prompt(queue)，
 * 而不是由外部进程另开一个会话或直接改会话日志。
 *
 * 安全边界：
 *   - 只绑定 127.0.0.1，端口自动选择；
 *   - 每个请求都要 Authorization: Bearer <token>；
 *   - token 与端口写入 $DSH_HOME/monitor-bridge.json（仅本机读取）；
 *   - 只接受 "发一条文本消息" 这一种操作，不提供会话删除/读取文件等能力。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

export const name = 'dsh-session-monitor-bridge'
export const inject = ['sessionController']

const MAX_BODY = 32 * 1024
const MAX_TEXT = 16000
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024
const MAX_UPLOAD_META = 128 * 1024
const MAX_ATTACHMENTS = 20
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function stateDir() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'plugins', 'dsh-session-monitor-bridge')
}

function stateFile() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'monitor-bridge.json')
}

function loadOrCreateToken(config) {
  if (typeof config.token === 'string' && config.token.length >= 16) return config.token
  const file = stateFile()
  try {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (old && typeof old.token === 'string' && old.token.length >= 16) return old.token
  } catch {
    /* new token */
  }
  return randomBytes(24).toString('hex')
}

function sendJson(res, status, body) {
  if (res.writableEnded) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { code: 'BAD_JSON' }))
      }
    })
    req.on('error', reject)
  })
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''))
  const right = Buffer.from(String(b || ''))
  return left.length === right.length && timingSafeEqual(left, right)
}

function cleanUploadName(raw, fallback) {
  let name = typeof raw === 'string' ? raw : ''
  name = name.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f"]/g, '_').trim()
  if (!name) name = fallback
  return name.slice(0, 180)
}

/** Yield the request body while enforcing an exact upper bound on bytes. */
async function* boundedUpload(req, declaredLength, limit) {
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) {
      const error = new Error(`附件过大（上限 ${Math.floor(limit / 1024 / 1024)} MB）`)
      error.code = 'UPLOAD_TOO_LARGE'
      throw error
    }
    yield chunk
  }
  if (declaredLength !== null && total !== declaredLength) {
    const error = new Error('附件上传中断，接收字节数与声明不一致')
    error.code = 'UPLOAD_INCOMPLETE'
    throw error
  }
  if (total === 0) {
    const error = new Error('附件内容为空')
    error.code = 'EMPTY_ATTACHMENT'
    throw error
  }
}

/** Read the multi-attachment framing `DSM2` + meta length + meta JSON, leaving file bytes streaming. */
function createByteSource(req) {
  const iterator = req[Symbol.asyncIterator]()
  let buffer = Buffer.alloc(0)
  let ended = false
  const pull = async () => {
    if (ended) return false
    const { value, done } = await iterator.next()
    if (done) {
      ended = true
      return false
    }
    if (value && value.length) buffer = buffer.length ? Buffer.concat([buffer, value]) : value
    return true
  }
  return {
    async readExact(n) {
      while (buffer.length < n) {
        if (!(await pull())) throw Object.assign(new Error('附件上传不完整'), { code: 'UPLOAD_INCOMPLETE' })
      }
      const out = buffer.subarray(0, n)
      buffer = buffer.subarray(n)
      return out
    },
    async* limited(n) {
      let remaining = n
      while (remaining > 0) {
        if (!buffer.length && !(await pull())) {
          throw Object.assign(new Error('附件上传中断，字节数不足'), { code: 'UPLOAD_INCOMPLETE' })
        }
        const take = Math.min(remaining, buffer.length)
        const chunk = buffer.subarray(0, take)
        buffer = buffer.subarray(take)
        remaining -= take
        yield chunk
      }
    },
  }
}

async function readMultiFrame(req) {
  const source = createByteSource(req)
  try {
    const header = await source.readExact(8)
    if (header.subarray(0, 4).toString('ascii') !== 'DSM2') {
      throw Object.assign(new Error('多附件上传格式不正确'), { code: 'BAD_UPLOAD_FRAME' })
    }
    const metaLen = header.readUInt32BE(4)
    if (metaLen < 2 || metaLen > MAX_UPLOAD_META) {
      throw Object.assign(new Error('多附件元数据不合法'), { code: 'BAD_UPLOAD_META' })
    }
    const metaBuf = await source.readExact(metaLen)
    let meta
    try {
      meta = JSON.parse(metaBuf.toString('utf8'))
    } catch {
      throw Object.assign(new Error('多附件元数据不是合法 JSON'), { code: 'BAD_UPLOAD_META' })
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw Object.assign(new Error('多附件元数据不合法'), { code: 'BAD_UPLOAD_META' })
    }
    return { ok: true, meta, metaLen, source }
  } catch (error) {
    return { ok: false, code: error && error.code ? error.code : 'UPLOAD_FAILED', error: error && error.message ? error.message : String(error) }
  }
}

function drain(req) {
  try { req.resume() } catch { /* ignore */ }
}

export function createBridgeHandler(ctx, token) {
  return async (req, res) => {
    const method = String(req.method || 'GET').toUpperCase()
    const reqUrl = new URL(String(req.url || '/'), 'http://127.0.0.1')
    if (method === 'GET' && req.url === '/health') {
      sendJson(res, 200, { ok: true, service: 'dsh-session-monitor-bridge' })
      return
    }
    const header = String(req.headers.authorization || '')
    const expected = `Bearer ${token}`
    if (!safeEqual(header, expected)) {
      sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: '令牌不正确' })
      return
    }
    // 在同一个请求里：先把原始字节流交给 DSH 的文件/图片上传服务，拿到同会话的
    // staged receipt，再用这个 receipt 发一条 prompt（可带文字说明）。手机端一次
    // 调用即可完成「上传 + 发到当前会话」，不需要把大文件转成 base64。
    if (method === 'POST' && reqUrl.pathname === '/send-attachment') {
      const sessionId = reqUrl.searchParams.get('sessionId') || ''
      const kind = reqUrl.searchParams.get('kind') === 'image' ? 'image' : 'file'
      const mediaType = String(reqUrl.searchParams.get('mediaType') || '').trim().toLowerCase()
      const text = String(reqUrl.searchParams.get('text') || '').trim()
      const providedId = String(reqUrl.searchParams.get('requestId') || '').trim()
      const requestId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,120}$/.test(providedId) ? providedId : randomUUID()
      const name = cleanUploadName(reqUrl.searchParams.get('name'), kind === 'image' ? 'photo' : 'file')
      if (!/^session-[A-Za-z0-9-]{6,}$/.test(sessionId)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_SESSION_ID', error: '会话 ID 格式不正确' })
        return
      }
      if (text.length > MAX_TEXT) {
        sendJson(res, 400, { ok: false, code: 'TEXT_TOO_LONG', error: `文字说明过长（最多 ${MAX_TEXT} 字）` })
        return
      }
      if (kind === 'image' && !IMAGE_TYPES.has(mediaType)) {
        sendJson(res, 400, { ok: false, code: 'UNSUPPORTED_IMAGE_TYPE', error: '只支持 PNG / JPEG / WebP / GIF 图片；其他格式请按文件上传' })
        return
      }
      const rawLength = req.headers['content-length']
      const declaredLength = rawLength === undefined ? null : Number(rawLength)
      if (declaredLength !== null && (!Number.isFinite(declaredLength) || declaredLength < 0)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_LENGTH', error: '附件长度不合法' })
        return
      }
      if (declaredLength !== null && declaredLength > MAX_UPLOAD_BYTES) {
        sendJson(res, 413, { ok: false, code: 'UPLOAD_TOO_LARGE', error: `附件过大（上限 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB）` })
        req.resume()
        return
      }
      if (declaredLength === 0) {
        sendJson(res, 400, { ok: false, code: 'EMPTY_ATTACHMENT', error: '附件内容为空' })
        return
      }
      const fileUploads = typeof ctx.get === 'function' ? ctx.get('fileUploads') : ctx.fileUploads
      if (!fileUploads || typeof fileUploads.uploadStream !== 'function' || typeof fileUploads.uploadImageStream !== 'function') {
        sendJson(res, 503, { ok: false, code: 'UPLOAD_UNAVAILABLE', error: '当前 DSH 没有附件上传服务，请升级并重启 DSH' })
        req.resume()
        return
      }
      const controller = new AbortController()
      const onClose = () => { if (!res.writableEnded) controller.abort() }
      res.on('close', onClose)
      let uploaded
      try {
        const data = boundedUpload(req, declaredLength, MAX_UPLOAD_BYTES)
        if (kind === 'image') {
          uploaded = await fileUploads.uploadImageStream({
            sessionId,
            data,
            mediaType,
            signal: controller.signal,
            name,
          })
        } else {
          uploaded = await fileUploads.uploadStream({
            sessionId,
            data,
            signal: controller.signal,
            name,
          })
        }
      } catch (error) {
        if (!res.writableEnded) {
          const tooLarge = error && error.code === 'UPLOAD_TOO_LARGE'
          sendJson(res, tooLarge ? 413 : 400, {
            ok: false,
            code: error && error.code ? error.code : 'UPLOAD_FAILED',
            error: error && error.message ? error.message : String(error),
          })
        }
        return
      } finally {
        res.off('close', onClose)
      }
      const attachment = kind === 'image' ? uploaded.image : uploaded.file
      const content = []
      if (text) content.push({ type: 'text', text })
      content.push({ type: 'file', receiptId: uploaded.receiptId })
      try {
        await ctx.sessionController.prompt(
          { requestId, sessionId, mode: 'queue', content },
          AbortSignal.timeout(30000),
        )
        sendJson(res, 200, {
          ok: true,
          accepted: true,
          sessionId,
          messageId: requestId,
          kind,
          receiptId: uploaded.receiptId,
          attachment,
        })
      } catch (error) {
        const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
        sendJson(res, timedOut ? 504 : 400, {
          ok: false,
          code: timedOut ? 'UNKNOWN_DELIVERY' : (error && error.code ? error.code : 'PROMPT_FAILED'),
          error: error && error.message ? error.message : String(error),
        })
      }
      return
    }
    // 多附件：一次读取多个文件/图片，逐个交给 DSH 上传服务拿 receipt，再合并成一条 prompt。
    // 请求体为 DSM2 帧：magic(4) + metaLen(4, BE) + meta JSON + 按 files 顺序拼接的原始字节。
    if (method === 'POST' && reqUrl.pathname === '/send-attachments') {
      const rawLength = req.headers['content-length']
      const declaredLength = rawLength === undefined ? null : Number(rawLength)
      if (declaredLength !== null && (!Number.isFinite(declaredLength) || declaredLength <= 0)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_LENGTH', error: '附件长度不合法' })
        drain(req)
        return
      }
      if (declaredLength !== null && declaredLength > MAX_UPLOAD_BYTES + MAX_UPLOAD_META + 16) {
        sendJson(res, 413, { ok: false, code: 'UPLOAD_TOO_LARGE', error: `附件总大小过大（上限 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB）` })
        drain(req)
        return
      }
      const fileUploads = typeof ctx.get === 'function' ? ctx.get('fileUploads') : ctx.fileUploads
      if (!fileUploads || typeof fileUploads.uploadStream !== 'function' || typeof fileUploads.uploadImageStream !== 'function') {
        sendJson(res, 503, { ok: false, code: 'UPLOAD_UNAVAILABLE', error: '当前 DSH 没有附件上传服务，请升级并重启 DSH' })
        drain(req)
        return
      }
      const framed = await readMultiFrame(req)
      if (!framed.ok) {
        sendJson(res, 400, { ok: false, code: framed.code, error: framed.error })
        drain(req)
        return
      }
      const meta = framed.meta
      const sessionId = typeof meta.sessionId === 'string' ? meta.sessionId : ''
      const text = typeof meta.text === 'string' ? meta.text.trim() : ''
      const providedId = typeof meta.requestId === 'string' ? meta.requestId.trim() : ''
      const requestId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,120}$/.test(providedId) ? providedId : randomUUID()
      const rawFiles = Array.isArray(meta.files) ? meta.files : []
      if (!/^session-[A-Za-z0-9-]{6,}$/.test(sessionId)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_SESSION_ID', error: '会话 ID 格式不正确' })
        drain(req)
        return
      }
      if (text.length > MAX_TEXT) {
        sendJson(res, 400, { ok: false, code: 'TEXT_TOO_LONG', error: `文字说明过长（最多 ${MAX_TEXT} 字）` })
        drain(req)
        return
      }
      if (rawFiles.length < 1 || rawFiles.length > MAX_ATTACHMENTS) {
        sendJson(res, 400, { ok: false, code: 'INVALID_ATTACHMENT_COUNT', error: `一次最多发送 ${MAX_ATTACHMENTS} 个附件` })
        drain(req)
        return
      }
      let totalBytes = 0
      const files = []
      for (const raw of rawFiles) {
        if (!raw || typeof raw !== 'object') {
          sendJson(res, 400, { ok: false, code: 'INVALID_ATTACHMENT', error: '附件描述不合法' })
          drain(req)
          return
        }
        const kind = raw.kind === 'image' ? 'image' : 'file'
        const mediaType = typeof raw.mediaType === 'string' ? raw.mediaType.trim().toLowerCase() : ''
        const name = cleanUploadName(raw.name, kind === 'image' ? 'photo' : 'file')
        const bytes = Number(raw.bytes)
        if (!Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_UPLOAD_BYTES) {
          sendJson(res, 400, { ok: false, code: 'INVALID_ATTACHMENT', error: '附件大小不合法' })
          drain(req)
          return
        }
        if (kind === 'image' && !IMAGE_TYPES.has(mediaType)) {
          sendJson(res, 400, { ok: false, code: 'UNSUPPORTED_IMAGE_TYPE', error: '只支持 PNG / JPEG / WebP / GIF 图片；其他格式请按文件上传' })
          drain(req)
          return
        }
        totalBytes += bytes
        files.push({ kind, name, mediaType, bytes })
      }
      if (totalBytes > MAX_UPLOAD_BYTES) {
        sendJson(res, 413, { ok: false, code: 'UPLOAD_TOO_LARGE', error: `附件总大小过大（上限 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB）` })
        drain(req)
        return
      }
      if (declaredLength !== null && declaredLength !== 8 + framed.metaLen + totalBytes) {
        sendJson(res, 400, { ok: false, code: 'UPLOAD_LENGTH_MISMATCH', error: '附件总字节数与声明不一致' })
        drain(req)
        return
      }
      const controller = new AbortController()
      const onClose = () => { if (!res.writableEnded) controller.abort() }
      res.on('close', onClose)
      const receipts = []
      const attachments = []
      try {
        for (const file of files) {
          const data = framed.source.limited(file.bytes)
          const uploaded = file.kind === 'image'
            ? await fileUploads.uploadImageStream({ sessionId, data, mediaType: file.mediaType, signal: controller.signal, name: file.name })
            : await fileUploads.uploadStream({ sessionId, data, signal: controller.signal, name: file.name })
          receipts.push(uploaded.receiptId)
          attachments.push(file.kind === 'image' ? uploaded.image : uploaded.file)
        }
      } catch (error) {
        if (!res.writableEnded) {
          sendJson(res, 400, {
            ok: false,
            code: error && error.code ? error.code : 'UPLOAD_FAILED',
            error: error && error.message ? error.message : String(error),
          })
        }
        drain(req)
        return
      } finally {
        res.off('close', onClose)
      }
      const content = []
      if (text) content.push({ type: 'text', text })
      for (const receiptId of receipts) content.push({ type: 'file', receiptId })
      try {
        await ctx.sessionController.prompt(
          { requestId, sessionId, mode: 'queue', content },
          AbortSignal.timeout(30000),
        )
        sendJson(res, 200, {
          ok: true,
          accepted: true,
          sessionId,
          messageId: requestId,
          receipts,
          attachments,
        })
      } catch (error) {
        const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
        sendJson(res, timedOut ? 504 : 400, {
          ok: false,
          code: timedOut ? 'UNKNOWN_DELIVERY' : (error && error.code ? error.code : 'PROMPT_FAILED'),
          error: error && error.message ? error.message : String(error),
        })
      }
      return
    }
    if (method === 'GET' && req.url === '/models') {
      const controller = typeof ctx.get === 'function' ? ctx.get('modelController') : ctx.modelController
      if (!controller || typeof controller.catalog !== 'function') {
        sendJson(res, 503, { ok: false, code: 'MODEL_CATALOG_UNAVAILABLE', error: '当前 DSH 没有模型目录服务' })
        return
      }
      try {
        const catalog = await controller.catalog()
        sendJson(res, 200, { ok: true, catalog })
      } catch (error) {
        sendJson(res, 503, {
          ok: false,
          code: error && error.code ? error.code : 'MODEL_CATALOG_FAILED',
          error: error && error.message ? error.message : String(error),
        })
      }
      return
    }
    // 只读诊断：查看某个 provider/model 在 DSH 眼里的能力声明（例如是否支持 image input），
    // 用来排查「模型实际支持图片，但 DSH 预检说 MODEL_DOES_NOT_SUPPORT_IMAGES」这类配置缺失。
    if (method === 'GET' && reqUrl.pathname === '/model-info') {
      const provider = String(reqUrl.searchParams.get('provider') || '').trim()
      const model = String(reqUrl.searchParams.get('model') || '').trim()
      if (!provider || !model || provider.length > 200 || model.length > 300 || /[\x00-\x1f]/.test(provider + model)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_INFO_REQUEST', error: 'provider / model 参数不合法' })
        return
      }
      const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm
      if (!llm || typeof llm.resolveModelInfo !== 'function') {
        sendJson(res, 503, { ok: false, code: 'LLM_INFO_UNAVAILABLE', error: '当前 DSH 没有模型能力查询服务' })
        return
      }
      try {
        const info = await llm.resolveModelInfo(provider, model)
        sendJson(res, 200, { ok: true, provider, model, info })
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          code: error && error.code ? error.code : 'MODEL_INFO_FAILED',
          error: error && error.message ? error.message : String(error),
        })
      }
      return
    }
    if (method === 'POST' && req.url === '/select-model') {
      let input
      try {
        input = await readBody(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, code: error.code || 'BAD_REQUEST', error: error.message })
        return
      }
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
      const provider = typeof input.provider === 'string' ? input.provider.trim() : ''
      const model = typeof input.model === 'string' ? input.model.trim() : ''
      const reasoningEffort = typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim() : ''
      if (!/^session-[A-Za-z0-9-]{6,}$/.test(sessionId) || !provider || provider.length > 200 || !model || model.length > 300 || /[\x00-\x1f]/.test(provider + model + reasoningEffort)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_SELECTION', error: '模型参数不合法' })
        return
      }
      if (!ctx.sessionController || typeof ctx.sessionController.selectModel !== 'function') {
        sendJson(res, 503, { ok: false, code: 'MODEL_SELECT_UNAVAILABLE', error: '当前 DSH 没有模型选择接口' })
        return
      }
      try {
        const result = await ctx.sessionController.selectModel({
          sessionId,
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        })
        sendJson(res, 200, {
          ok: true,
          selected: result && result.selected ? result.selected : { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) },
        })
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          code: error && error.code ? error.code : 'MODEL_SELECT_FAILED',
          error: error && error.message ? error.message : String(error),
        })
      }
      return
    }
    if (method !== 'POST' || req.url !== '/send') {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '没有这个路由' })
      return
    }
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      sendJson(res, 400, { ok: false, code: error.code || 'BAD_REQUEST', error: error.message })
      return
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!/^session-[A-Za-z0-9-]{6,}$/.test(sessionId)) {
      sendJson(res, 400, { ok: false, code: 'INVALID_SESSION_ID', error: '会话 ID 格式不正确' })
      return
    }
    if (!text) {
      sendJson(res, 400, { ok: false, code: 'EMPTY_TEXT', error: '消息不能为空' })
      return
    }
    if (text.length > MAX_TEXT) {
      sendJson(res, 400, { ok: false, code: 'TEXT_TOO_LONG', error: `消息过长（最多 ${MAX_TEXT} 字）` })
      return
    }
    const providedId = typeof body.requestId === 'string' ? body.requestId.trim() : ''
    const requestId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,120}$/.test(providedId) ? providedId : randomUUID()
    try {
      await ctx.sessionController.prompt(
        { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
        AbortSignal.timeout(30000),
      )
      sendJson(res, 200, { ok: true, accepted: true, sessionId, messageId: requestId })
    } catch (error) {
      // 桥侧等待超时/中断：投递结果未知，明确标记，调用方不得据此自动重发
      const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      sendJson(res, timedOut ? 504 : 400, {
        ok: false,
        code: timedOut ? 'UNKNOWN_DELIVERY' : (error && error.code ? error.code : 'PROMPT_FAILED'),
        error: error && error.message ? error.message : String(error),
      })
    }
  }
}

export function apply(ctx, config = {}) {
  const token = loadOrCreateToken(config || {})
  const handler = createBridgeHandler(ctx, token)
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', error: error && error.message ? error.message : String(error) })
    })
  })
  server.keepAliveTimeout = 5000
  const listen = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(Number.isInteger(config?.port) ? config.port : 0, '127.0.0.1', () => resolve(server.address()))
  })
  listen.then((address) => {
    try {
      fs.mkdirSync(stateDir(), { recursive: true })
      fs.writeFileSync(stateFile(), JSON.stringify({ port: address.port, token, pid: process.pid, startedAt: Date.now() }, null, 2), { mode: 0o600 })
    } catch (error) {
      ctx.logger?.warn?.('session-monitor-bridge: 写入本地发现文件失败：' + (error && error.message ? error.message : String(error)))
    }
  }).catch((error) => {
    ctx.logger?.warn?.('session-monitor-bridge: 启动本地接口失败：' + (error && error.message ? error.message : String(error)))
  })

  const cleanup = () => {
    try { server.close() } catch { /* ignore */ }
    try {
      const current = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
      if (current && current.token === token) fs.rmSync(stateFile(), { force: true })
    } catch { /* ignore */ }
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => cleanup)
  else if (typeof ctx.on === 'function') ctx.on('dispose', cleanup)
  return cleanup
}
