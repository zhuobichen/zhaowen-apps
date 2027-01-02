/**
 * DSH 会话监视器 —— 本地服务端（Node，无 Electron 依赖）。
 *
 * - HTTP 只绑 127.0.0.1，带每进程随机 token（URL ?t= 换 HttpOnly Cookie）
 * - 页面通过 SSE (/api/events) 接收快照；没有打开的窗口时服务自动退出
 * - 扫描在 worker 线程里，避免大日志拖慢界面
 * - 完成通知由页面用浏览器 Notification API 弹出（服务端只负责推送快照）
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { Worker } from 'node:worker_threads'
import { codexHome } from './codex.js'
import { createSender, validateSendRequest, callDshBridge, sendDshAttachmentViaBridge, sendDshAttachmentsViaBridge } from './send.js'
import { resolveSessionFile } from './history.js'
import { DshMetadata, dshHomeFromSessionsRoot } from './dsh-meta.js'
import { readDshBalance } from './balance.js'
import { DeviceStore, rolePermissions } from './devices.js'
import { ReceiptStore } from './receipts.js'
import { CompletionFeed } from './completions.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_DIR = path.resolve(__dirname, '..')
const RENDERER_DIR = path.join(__dirname, 'renderer')
const POLL_MS = 1500
export const DEFAULT_PORT = Number(process.env.DSH_MONITOR_PORT) || 47810
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
const MAX_ATTACHMENT_META = 64 * 1024
const MAX_MULTI_META = 128 * 1024
const MAX_ATTACHMENTS = 20
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/* ---------------- 应用目录与配置 ---------------- */

export function appDataDir() {
  if (process.env.DSH_MONITOR_HOME) return process.env.DSH_MONITOR_HOME
  // 便携优先：数据放在应用目录下的 .data（不污染用户目录，也避开不可写的缓存位置）
  const local = path.join(APP_DIR, '.data')
  try {
    fs.mkdirSync(local, { recursive: true })
    fs.accessSync(local, fs.constants.W_OK)
    return local
  } catch {
    /* 应用目录不可写时退回系统目录 */
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'dsh-session-monitor')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'dsh-session-monitor')
}

function configPath() {
  return path.join(appDataDir(), 'config.json')
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'))
  } catch {
    return {}
  }
}

function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch }
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true })
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 2))
  } catch (error) {
    console.error('[config] save failed:', error && error.message)
  }
  return next
}

export function looksLikeSessionsRoot(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory())
  } catch {
    return false
  }
}

export function findSessionsRoot() {
  const config = loadConfig()
  const candidates = []
  if (typeof config.sessionsRoot === 'string' && config.sessionsRoot) candidates.push(config.sessionsRoot)
  if (process.env.DSH_HOME) candidates.push(path.join(process.env.DSH_HOME, 'sessions'))
  candidates.push(path.join(os.homedir(), '.dsh', 'sessions'))
  candidates.push(path.join(os.homedir(), 'dsh', 'home', 'sessions'))
  // 从应用目录向上找 dsh/home/sessions（仓库里 zhaowen-apps/<app> 与 dsh/home 同级时的常见布局）
  let dir = APP_DIR
  for (let i = 0; i < 5; i += 1) {
    candidates.push(path.join(dir, 'dsh', 'home', 'sessions'))
    candidates.push(path.join(dir, '.dsh', 'sessions'))
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const candidate of candidates) {
    if (looksLikeSessionsRoot(candidate)) return candidate
  }
  return null
}

/* ---------------- 格式化 ---------------- */

function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return ''
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分 ${sec % 60} 秒`
  const hour = Math.floor(min / 60)
  return `${hour} 小时 ${min % 60} 分`
}

/* ---------------- 扫描（worker 线程） ---------------- */

let worker = null
let sessionsRoot = null
let lastSnapshot = null
const sseClients = new Set()
let sender = null
let devicesStore = null
let receiptsStore = null
let feedStore = null
let lastScan = { ok: false, lastSuccessAt: 0, error: '正在读取…' }
let historyWorker = null
let historySeq = 0
const historyPending = new Map()

function initServices() {
  const dir = appDataDir()
  devicesStore = new DeviceStore({ file: path.join(dir, 'devices.json') })
  receiptsStore = new ReceiptStore({ file: path.join(dir, 'receipts.json') })
  receiptsStore.failStalePending()
  feedStore = new CompletionFeed({ file: path.join(dir, 'completions.json') })
}

function ensureHistoryWorker() {
  if (historyWorker) return historyWorker
  const current = new Worker(new URL('./history-worker.js', import.meta.url), { execArgv: [] })
  historyWorker = current
  current.on('message', (message) => {
    const pending = historyPending.get(message.id)
    if (!pending) return
    clearTimeout(pending.timer)
    historyPending.delete(message.id)
    pending.resolve(message.result)
  })
  const failAll = (error) => {
    if (historyWorker === current) historyWorker = null
    for (const [id, pending] of historyPending) {
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, code: 'HISTORY_READ_FAILED', error: error || '历史读取线程退出' })
      historyPending.delete(id)
    }
  }
  current.on('error', (error) => failAll(error && error.message ? error.message : String(error)))
  current.on('exit', (code) => {
    if (code !== 0) failAll(`历史读取线程退出（code=${code}）`)
    else if (historyWorker === current) historyWorker = null
  })
  return current
}

function requestHistory(req, timeoutMs = 20000) {
  const active = ensureHistoryWorker()
  const id = ++historySeq
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      historyPending.delete(id)
      resolve({ ok: false, code: 'HISTORY_TIMEOUT', error: '历史读取超时' })
    }, timeoutMs)
    historyPending.set(id, { resolve, timer })
    try {
      active.postMessage({ type: 'history', id, req })
    } catch (error) {
      clearTimeout(timer)
      historyPending.delete(id)
      resolve({ ok: false, code: 'HISTORY_READ_FAILED', error: error && error.message ? error.message : String(error) })
    }
  })
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex')
}

function resolveKnownSession(source, sessionId) {
  if (!lastSnapshot) return null
  const pools = [lastSnapshot.all || [], lastSnapshot.running || [], lastSnapshot.completed || []]
  for (const pool of pools) {
    const hit = pool.find((item) => (item.source || 'dsh') === source && item.sessionId === sessionId)
    if (hit) return hit
  }
  return null
}

function getSender() {
  if (!sender) {
    sender = createSender({
      appDataDir: appDataDir(),
      dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
      codexHome: codexHome(),
    })
  }
  return sender
}

function currentDshHome() {
  if (sessionsRoot) return dshHomeFromSessionsRoot(sessionsRoot)
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function bridgeCall(opts) {
  return callDshBridge({
    appDataDir: appDataDir(),
    dshHome: currentDshHome(),
    pathname: opts.pathname,
    method: opts.method || 'GET',
    body: opts.body ?? null,
    timeoutMs: opts.timeoutMs || 20000,
  })
}

function broadcastSnapshot() {
  if (lastSnapshot === null) return
  const payload = `event: snapshot\ndata: ${JSON.stringify(lastSnapshot)}\n\n`
  for (const res of sseClients) {
    try {
      res.write(payload)
    } catch {
      /* 单个连接写失败不影响其它连接 */
    }
  }
}

function startScanner() {
  if (worker) {
    const old = worker
    worker = null
    old.terminate().catch(() => {})
  }
  sessionsRoot = findSessionsRoot()
  lastSnapshot = null
  const current = new Worker(new URL('./worker.js', import.meta.url), {
    workerData: { sessionsRoot, codexRoot: codexHome(), pollMs: POLL_MS },
    execArgv: [],
  })
  worker = current
  lastScan = { ok: false, lastSuccessAt: 0, error: '正在读取…' }
  current.on('message', (message) => {
    if (worker !== current) return
    if (message.type === 'scan') {
      const snap = message.snapshot
      const scan = snap.scan && typeof snap.scan === 'object' ? snap.scan : { ok: true, error: '' }
      lastScan = { ok: scan.ok !== false, lastSuccessAt: Date.now(), error: scan.error || '' }
      lastSnapshot = { ...snap, scan: lastScan }
      if (Array.isArray(message.completions) && feedStore) {
        for (const item of message.completions) feedStore.append(item)
      }
      broadcastSnapshot()
    } else if (message.type === 'error') {
      console.error('[scan] error:', message.message)
      lastScan = { ...lastScan, ok: false, error: message.message || '扫描失败' }
      if (lastSnapshot) {
        lastSnapshot = { ...lastSnapshot, scan: lastScan }
        broadcastSnapshot()
      }
    }
  })
  current.on('error', (error) => console.error('[worker] failed:', error && error.message))
  current.on('exit', (code) => {
    if (worker === current) worker = null
    if (code !== 0 && code !== 1) console.error('[worker] exited with', code)
  })
}

/* ---------------- 辅助动作 ---------------- */

function runPowerShell(script, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, error: error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, code, stdout, stderr })
    })
  })
}

async function chooseRootDialog() {
  const outFile = path.join(appDataDir(), `picked-${process.pid}.txt`)
  try {
    fs.mkdirSync(appDataDir(), { recursive: true })
    fs.rmSync(outFile, { force: true })
  } catch {
    /* ignore */
  }
  // 用 PowerShell 弹 Windows 的文件夹选择框（Windows PowerShell 5.1 支持 WinForms）
  const script = `
Add-Type -AssemblyName System.Windows.Forms | Out-Null
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择 DSH 数据目录（DSH_HOME，或它下面的 sessions 目录）'
$dialog.ShowNewFolderButton = $false
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.WindowState = 'Minimized'
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(-2000, -2000)
$owner.Show()
$result = $dialog.ShowDialog($owner)
$owner.Close()
if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
  [System.IO.File]::WriteAllText('${outFile.replace(/'/g, "''")}', $dialog.SelectedPath, (New-Object System.Text.UTF8Encoding $false))
}
`
  const result = await runPowerShell(script, { timeoutMs: 180000 })
  let picked = ''
  try {
    picked = fs.readFileSync(outFile, 'utf8').trim()
  } catch {
    picked = ''
  }
  try {
    fs.rmSync(outFile, { force: true })
  } catch {
    /* ignore */
  }
  if (!result.ok && picked === '') return { canceled: true }
  if (picked === '') return { canceled: true }
  let next = null
  if (looksLikeSessionsRoot(path.join(picked, 'sessions'))) next = path.join(picked, 'sessions')
  else if (looksLikeSessionsRoot(picked)) next = picked
  if (!next) return { error: '这个目录下没有找到 sessions（需要有工作区子目录）' }
  saveConfig({ sessionsRoot: next })
  startScanner()
  return { ok: true, sessionsRoot: next }
}

function startupVbsPath() {
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'DSH 会话监视器.vbs')
}

function isAutostartEnabled() {
  try {
    return fs.existsSync(startupVbsPath())
  } catch {
    return false
  }
}

function setAutostart(enabled) {
  const file = startupVbsPath()
  try {
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const node = process.execPath
      const launcher = path.join(APP_DIR, 'src', 'launcher.js')
      const content = [
        'Set sh = CreateObject("WScript.Shell")',
        `sh.Run """${node}"" ""${launcher}""", 0, False`,
        '',
      ].join('\r\n')
      fs.writeFileSync(file, content, 'utf8')
    } else {
      fs.rmSync(file, { force: true })
    }
    return true
  } catch (error) {
    console.error('[autostart] failed:', error && error.message)
    return false
  }
}

/* ---------------- HTTP 服务 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
  }
  return out
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        req.destroy()
        resolve({})
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

/**
 * 手机上传附件使用自定义流式帧：`DSM1`(4) + 元数据长度(4, BE) + 元数据 JSON + 原始文件字节。
 * 这里只读取帧头与元数据，剩下的字节由 `framedFileChunks` 直接转成流交给 DSH 桥——
 * 不落临时文件、不把大文件读进内存，也不把长文字说明塞进 URL/Header。
 */
async function readUploadPrefix(req, magic = 'DSM1', maxMeta = MAX_ATTACHMENT_META) {
  const iterator = req[Symbol.asyncIterator]()
  let buffer = Buffer.alloc(0)
  const pull = async () => {
    const { value, done } = await iterator.next()
    if (done) return false
    if (value && value.length) buffer = buffer.length ? Buffer.concat([buffer, value]) : value
    return true
  }
  const need = async (n) => {
    while (buffer.length < n) {
      if (!(await pull())) throw Object.assign(new Error('附件上传不完整'), { code: 'UPLOAD_INCOMPLETE' })
    }
    const out = buffer.subarray(0, n)
    buffer = buffer.subarray(n)
    return out
  }
  try {
    const header = await need(8)
    if (header.subarray(0, 4).toString('ascii') !== magic) {
      throw Object.assign(new Error('附件上传格式不正确'), { code: 'BAD_UPLOAD_FRAME' })
    }
    const metaLen = header.readUInt32BE(4)
    if (metaLen < 2 || metaLen > maxMeta) {
      throw Object.assign(new Error('附件元数据不合法'), { code: 'BAD_UPLOAD_META' })
    }
    const metaBuf = await need(metaLen)
    let meta
    try {
      meta = JSON.parse(metaBuf.toString('utf8'))
    } catch {
      throw Object.assign(new Error('附件元数据不是合法 JSON'), { code: 'BAD_UPLOAD_META' })
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw Object.assign(new Error('附件元数据不合法'), { code: 'BAD_UPLOAD_META' })
    }
    return { ok: true, meta, prefixLength: 8 + metaLen, iterator, leftover: buffer }
  } catch (error) {
    return { ok: false, code: error && error.code ? error.code : 'UPLOAD_FAILED', error: error && error.message ? error.message : String(error) }
  }
}

async function* framedFileChunks(iterator, initial, expectedLength) {
  let total = 0
  const take = (chunk) => {
    if (!chunk || !chunk.length) return null
    total += chunk.length
    if (total > expectedLength || total > MAX_ATTACHMENT_BYTES) {
      throw Object.assign(new Error('附件字节数超过声明长度'), { code: 'UPLOAD_TOO_LARGE' })
    }
    return chunk
  }
  if (initial && initial.length) {
    const first = take(initial)
    if (first) yield first
  }
  while (true) {
    const { value, done } = await iterator.next()
    if (done) break
    const chunk = take(value)
    if (chunk) yield chunk
  }
  if (total !== expectedLength) {
    throw Object.assign(new Error('附件上传中断，接收字节数与声明不一致'), { code: 'UPLOAD_INCOMPLETE' })
  }
}

function drainRequest(req) {
  try { req.resume() } catch { /* ignore */ }
}

function buildDsm2Prefix(meta) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8')
  if (metaBuf.length > MAX_MULTI_META) {
    throw Object.assign(new Error('附件元数据过大'), { code: 'UPLOAD_META_TOO_LARGE' })
  }
  const prefix = Buffer.alloc(8 + metaBuf.length)
  prefix.write('DSM2', 0, 'ascii')
  prefix.writeUInt32BE(metaBuf.length, 4)
  metaBuf.copy(prefix, 8)
  return prefix
}

function networkUrls(port) {
  const urls = []
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const entry of list || []) {
        if (entry.family === 'IPv4' && !entry.internal) urls.push(`http://${entry.address}:${port}`)
      }
    }
  } catch {
    /* ignore */
  }
  // Tailscale 地址排前面（手机在外网也能连）
  urls.sort((a, b) => Number(b.includes('://100.')) - Number(a.includes('://100.')))
  return urls
}

export function createHttpServer(token, version = '0.0.0') {
  const server = http.createServer(async (req, res) => {
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    const method = String(req.method || 'GET').toUpperCase()
    const cookies = parseCookies(req.headers.cookie)
    const queryToken = url.searchParams.get('t') || ''
    const authHeader = String(req.headers.authorization || '')
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    const localAuthed = queryToken === token || cookies.dsm_token === token || bearer === token
    const device = !localAuthed && bearer && devicesStore ? devicesStore.authenticate(bearer) : null
    const authed = localAuthed || Boolean(device)
    const deviceId = device ? device.id : null
    const perms = device ? rolePermissions(device.role) : { watch: true, read: true, send: true }
    const deny = (status, code, error) => sendJson(res, status, { ok: false, code, error })

    const fail = (status, code, error) => {
      deny(status, code, error)
    }

    // ---- 匿名配对入口（用一次性配对码换设备独立凭据，默认只有监视权限） ----
    if (method === 'GET' && url.pathname === '/api/pair/info') {
      const checked = devicesStore ? devicesStore.peekCode(url.searchParams.get('code') || '') : { ok: false, error: '服务未就绪' }
      if (!checked.ok) {
        fail(400, checked.code || 'PAIR_CODE_INVALID', checked.error || '配对码无效')
        return
      }
      sendJson(res, 200, { ok: true, serverName: os.hostname(), version })
      return
    }
    if (method === 'POST' && url.pathname === '/api/pair') {
      const body = await readJsonBody(req)
      const result = devicesStore
        ? devicesStore.pair({ code: body?.code, name: body?.name, platform: body?.platform })
        : { ok: false, error: '服务未就绪' }
      if (result.ok) result.serverName = os.hostname()
      sendJson(res, result.ok ? 200 : 400, result)
      return
    }

    if (!authed) {
      if (url.pathname.startsWith('/api/')) {
        fail(401, 'UNAUTHORIZED', '未配对或凭据已失效')
        return
      }
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('unauthorized')
      return
    }
    if (queryToken === token && url.pathname === '/') {
      res.setHeader('set-cookie', `dsm_token=${token}; HttpOnly; SameSite=Strict; Path=/`)
    }
    const requireLocal = () => {
      if (localAuthed) return true
      fail(403, 'FORBIDDEN', '该接口仅本机窗口可用')
      return false
    }

    // ---- 静态文件（仅本机窗口） ----
    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/app.js' || url.pathname === '/style.css' || url.pathname === '/icon.png' || url.pathname === '/favicon.ico')) {
      if (!requireLocal()) return
      const file = url.pathname === '/icon.png' || url.pathname === '/favicon.ico'
        ? path.join(APP_DIR, 'assets', url.pathname === '/icon.png' ? 'icon.png' : 'favicon.ico')
        : path.join(RENDERER_DIR, url.pathname === '/' || url.pathname === '/index.html' ? 'index.html' : url.pathname.slice(1))
      serveFile(res, file)
      return
    }

    // ---- 本机管理 API（设备凭据一律 403） ----
    if (method === 'GET' && url.pathname === '/api/snapshot') {
      if (!requireLocal()) return
      sendJson(res, 200, lastSnapshot)
      return
    }
    // 本机窗口的 DeepSeek 余额（只读 DSH 余额插件落盘的读数，不直接请求余额 API）
    if (method === 'GET' && url.pathname === '/api/balance') {
      if (!requireLocal()) return
      sendJson(res, 200, readDshBalance({ dshHome: currentDshHome() }))
      return
    }
    // 手机 App 用的精简快照：不带本机路径 cwd，只保留展示与通知需要的字段
    if (method === 'GET' && url.pathname === '/api/mobile/snapshot') {
      const snap = lastSnapshot
      const compact = snap === null
        ? { ok: true, loading: true, serverTime: Date.now(), scan: lastScan, running: [], completed: [], sessions: [], subagents: [] }
        : {
            ok: true,
            loading: false,
            serverTime: Date.now(),
            updatedAt: snap.updatedAt,
            scan: lastScan,
            sources: snap.sources || null,
            running: (snap.running || []).map((item) => ({
              source: item.source || 'dsh',
              sessionId: item.sessionId,
              title: item.title,
              workspace: item.workspace,
              workspaceId: item.workspaceId || '',
              runningSince: item.runningSince,
              lastActivityAt: item.lastActivityAt,
              quietMs: item.quietMs,
              childrenCount: item.childrenCount || 0,
              runningChildren: item.runningChildren || 0,
            })),
            completed: (snap.completed || []).slice(0, 60).map((item) => ({
              source: item.source || 'dsh',
              sessionId: item.sessionId,
              title: item.title,
              workspace: item.workspace,
              workspaceId: item.workspaceId || '',
              endedAt: item.endedAt,
              durationMs: item.durationMs,
              reason: item.reason,
              turn: item.turn,
              lastActivityAt: item.lastActivityAt,
              childrenCount: item.childrenCount || 0,
              runningChildren: item.runningChildren || 0,
            })),
            // 全部未归档会话（WebUI 侧栏可见 + Codex rollout），含运行中/已完成/空闲
            sessions: (snap.all || []).map((item) => ({
              source: item.source || 'dsh',
              sessionId: item.sessionId,
              title: item.title,
              workspace: item.workspace,
              workspaceId: item.workspaceId || '',
              status: item.status || 'idle',
              runningSince: item.runningSince || 0,
              lastActivityAt: item.lastActivityAt || 0,
              quietMs: item.quietMs || 0,
              endedAt: item.endedAt || 0,
              durationMs: item.durationMs ?? null,
              reason: item.reason || '',
              childrenCount: item.childrenCount || 0,
              runningChildren: item.runningChildren || 0,
            })),
            // 子代理会话：挂在父会话下，不是单独会话
            subagents: (snap.subagents || []).slice(0, 200).map((item) => ({
              source: item.source || 'dsh',
              sessionId: item.sessionId,
              parentId: item.parentId || '',
              title: item.title || '子代理会话',
              workspace: item.workspace || '',
              workspaceId: item.workspaceId || '',
              running: Boolean(item.running),
              runningSince: item.runningSince || 0,
              lastActivityAt: item.lastActivityAt || 0,
              quietMs: item.quietMs || 0,
            })),
          }
      sendJson(res, 200, compact)
      return
    }
    // 手机端余额：读取该电脑 DSH 余额插件的当前读数（需要「可阅读」权限）
    if (method === 'GET' && url.pathname === '/api/mobile/balance') {
      if (!perms.read) {
        fail(403, 'FORBIDDEN', '该设备没有查看余额的权限（需要「可阅读」权限）')
        return
      }
      sendJson(res, 200, readDshBalance({ dshHome: currentDshHome() }))
      return
    }
    // 手机端：结束事件游标（断线重连补通知；首次不带 since 只建基线）
    if (method === 'GET' && url.pathname === '/api/mobile/events') {
      const sinceRaw = url.searchParams.get('since')
      if (!sinceRaw || sinceRaw === '-1' || sinceRaw === 'baseline') {
        sendJson(res, 200, { ok: true, baseline: true, items: [], latestId: feedStore ? feedStore.latestId() : 0 })
        return
      }
      const page = feedStore ? feedStore.since(sinceRaw) : { items: [], latestId: 0 }
      sendJson(res, 200, { ok: true, baseline: false, items: page.items, latestId: page.latestId })
      return
    }
    // 手机端：只读历史对话（server 明确过滤掉工具调用/结果与推理内容）
    if (method === 'GET' && url.pathname === '/api/mobile/history') {
      if (!perms.read) {
        fail(403, 'FORBIDDEN', '该设备没有查看历史的权限（请在电脑端把设备权限改为「可阅读」）')
        return
      }
      const source = url.searchParams.get('source') === 'codex' ? 'codex' : 'dsh'
      const sessionId = url.searchParams.get('sessionId') || ''
      const limit = url.searchParams.get('limit') || '60'
      const before = url.searchParams.get('before') || ''
      let result
      try {
        result = await requestHistory({
          source,
          sessionsRoot,
          codexRoot: lastSnapshot?.codexRoot || codexHome(),
          sessionId,
          limit,
          before,
        })
      } catch (error) {
        result = { ok: false, code: 'HISTORY_READ_FAILED', error: error && error.message ? error.message : String(error) }
      }
      // 历史里出现与请求编号对应的用户消息 → 回执标为「已写入会话」
      if (result && result.ok && receiptsStore) {
        const rpcMap = new Map()
        for (const m of result.messages || []) {
          if (m && m.rpcId) rpcMap.set(m.rpcId, m.msgId || m.id || null)
        }
        for (const p of result.pending || []) {
          if (p && p.rpcId) rpcMap.set(p.rpcId, p.msgId || p.id || null)
        }
        if (rpcMap.size > 0) receiptsStore.reconcile(sessionId, rpcMap)
      }
      sendJson(res, 200, result)
      return
    }
    // 下载前预检：明确告诉客户端文件名、真实大小，以及该文件是否通过本会话白名单校验
    if (method === 'GET' && url.pathname === '/api/mobile/file-info') {
      if (!perms.read) {
        fail(403, 'FORBIDDEN', '该设备没有下载文件的权限')
        return
      }
      const source = url.searchParams.get('source') === 'codex' ? 'codex' : 'dsh'
      const sessionId = url.searchParams.get('sessionId') || ''
      const attachmentId = url.searchParams.get('attachmentId') || ''
      const filePath = url.searchParams.get('path') || ''
      let file
      try {
        file = resolveSessionFile({
          source,
          sessionsRoot,
          codexRoot: lastSnapshot?.codexRoot || codexHome(),
          sessionId,
          attachmentId,
          filePath,
        })
      } catch (error) {
        file = { ok: false, code: 'FILE_RESOLVE_FAILED', error: error && error.message ? error.message : String(error) }
      }
      if (!file || !file.ok) {
        sendJson(res, 200, {
          ok: true,
          allowed: false,
          code: (file && file.code) || 'FILE_NOT_REFERENCED',
          error: (file && file.error) || '该文件不在本会话对话中，不允许下载',
        })
        return
      }
      let st
      try {
        st = fs.statSync(file.path)
        if (!st.isFile()) throw new Error('not a file')
      } catch {
        sendJson(res, 200, { ok: true, allowed: false, code: 'FILE_NOT_FOUND', error: '文件不存在或不可读' })
        return
      }
      sendJson(res, 200, {
        ok: true,
        allowed: true,
        name: file.name || path.basename(file.path) || 'download',
        bytes: st.size,
        kind: file.kind || (file.attachmentId ? 'file' : 'link'),
        attachmentId: file.attachmentId || '',
        mode: 'attachment',
        check: '仅允许下载本会话对话中真实引用过的文件',
      })
      return
    }
    // 手机端文件传输通道：只放行本会话对话里出现过的附件 / 本地 Markdown 链接
    if (method === 'GET' && url.pathname === '/api/mobile/file') {
      if (!perms.read) {
        fail(403, 'FORBIDDEN', '该设备没有下载文件的权限')
        return
      }
      const source = url.searchParams.get('source') === 'codex' ? 'codex' : 'dsh'
      const sessionId = url.searchParams.get('sessionId') || ''
      const attachmentId = url.searchParams.get('attachmentId') || ''
      const filePath = url.searchParams.get('path') || ''
      let file
      try {
        file = resolveSessionFile({
          source,
          sessionsRoot,
          codexRoot: lastSnapshot?.codexRoot || codexHome(),
          sessionId,
          attachmentId,
          filePath,
        })
      } catch (error) {
        file = { ok: false, code: 'FILE_RESOLVE_FAILED', error: error && error.message ? error.message : String(error) }
      }
      if (!file || !file.ok) {
        sendJson(res, file && file.code === 'FILE_NOT_FOUND' ? 404 : 400, {
          ok: false,
          code: (file && file.code) || 'FILE_NOT_FOUND',
          error: (file && file.error) || '文件不可下载',
        })
        return
      }
      let st
      try {
        st = fs.statSync(file.path)
        if (!st.isFile()) throw new Error('not a file')
      } catch {
        fail(404, 'FILE_NOT_FOUND', '文件不存在或不可读')
        return
      }
      const name = String(file.name || path.basename(file.path) || 'download').replace(/[\r\n"]/g, '_')
      const headers = {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'cache-control': 'no-store',
        'accept-ranges': 'bytes',
      }
      let start = 0
      let end = st.size - 1
      let status = 200
      const range = String(req.headers.range || '')
      const m = /^bytes=(\d*)-(\d*)$/.exec(range)
      if (m && st.size > 0) {
        if (m[1] === '' && m[2] !== '') {
          start = Math.max(0, st.size - Number(m[2]))
        } else {
          start = Number(m[1] || 0)
          if (m[2] !== '') end = Math.min(st.size - 1, Number(m[2]))
        }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= st.size) {
          res.writeHead(416, { 'content-range': `bytes */${st.size}` })
          res.end()
          return
        }
        status = 206
        headers['content-range'] = `bytes ${start}-${end}/${st.size}`
      }
      headers['content-length'] = String(Math.max(0, end - start + 1))
      res.writeHead(status, headers)
      if (st.size === 0) {
        res.end()
        return
      }
      const stream = fs.createReadStream(file.path, { start, end })
      stream.on('error', () => {
        try { res.destroy() } catch { /* ignore */ }
      })
      res.on('close', () => stream.destroy())
      stream.pipe(res)
      return
    }
    // 手机端模型目录 + 当前会话模型（与 DSH WebUI 使用同一 modelController / sessionController）
    if (method === 'GET' && url.pathname === '/api/mobile/models') {
      if (!perms.read) {
        fail(403, 'FORBIDDEN', '该设备没有读取模型的权限')
        return
      }
      const source = url.searchParams.get('source') === 'codex' ? 'codex' : 'dsh'
      const sessionId = url.searchParams.get('sessionId') || ''
      if (source !== 'dsh') {
        sendJson(res, 200, { ok: false, code: 'UNSUPPORTED_SOURCE', error: '目前只支持切换 DSH 会话的模型' })
        return
      }
      const metadata = new DshMetadata({ dshHome: currentDshHome() })
      metadata.refresh()
      const current = metadata.modelSelectionOf(sessionId)
      const bridged = await bridgeCall({ pathname: '/models' })
      if (!bridged.ok) {
        sendJson(res, 200, {
          ok: true,
          source,
          sessionId,
          current,
          groups: [],
          bridgeAvailable: false,
          code: bridged.code,
          error: bridged.error || 'DSH 本地桥未运行；安装并重启 DSH 后可切换模型',
        })
        return
      }
      const catalog = bridged.catalog && typeof bridged.catalog === 'object' ? bridged.catalog : {}
      sendJson(res, 200, {
        ok: true,
        source,
        sessionId,
        current,
        groups: Array.isArray(catalog.groups) ? catalog.groups : [],
        failures: Array.isArray(catalog.failures) ? catalog.failures : [],
        default: catalog.default || null,
        bridgeAvailable: true,
      })
      return
    }
    if (method === 'POST' && url.pathname === '/api/mobile/select-model') {
      if (!perms.send) {
        fail(403, 'FORBIDDEN', '该设备没有切换模型的权限（需要「可发送」权限）')
        return
      }
      const body = await readJsonBody(req)
      const source = body && body.source === 'codex' ? 'codex' : (body && body.source === 'dsh' ? 'dsh' : '')
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
      const model = typeof body?.model === 'string' ? body.model.trim() : ''
      const reasoningEffort = typeof body?.reasoningEffort === 'string' ? body.reasoningEffort.trim() : ''
      if (source !== 'dsh') {
        sendJson(res, 400, { ok: false, code: 'UNSUPPORTED_SOURCE', error: '目前只支持切换 DSH 会话的模型' })
        return
      }
      if (!/^session-[A-Za-z0-9-]{6,}$/.test(sessionId) || !provider || provider.length > 200 || !model || model.length > 300 || /[\x00-\x1f]/.test(provider + model + reasoningEffort)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_SELECTION', error: '模型参数不合法' })
        return
      }
      const bridged = await bridgeCall({
        pathname: '/select-model',
        method: 'POST',
        body: {
          sessionId,
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        },
        timeoutMs: 20000,
      })
      if (!bridged.ok) {
        sendJson(res, 400, {
          ok: false,
          code: bridged.code || 'MODEL_SELECT_FAILED',
          error: bridged.error || '切换模型失败（需要桥插件运行且会话可用）',
        })
        return
      }
      const selected = bridged.selected || { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
      sendJson(res, 200, { ok: true, sessionId, selected })
      return
    }
    // 发送回执查询
    if (method === 'GET' && url.pathname === '/api/mobile/send-status') {
      const source = url.searchParams.get('source') === 'codex' ? 'codex' : 'dsh'
      const sessionId = url.searchParams.get('sessionId') || ''
      const requestId = url.searchParams.get('requestId') || ''
      const receipt = receiptsStore ? receiptsStore.get({ deviceId: deviceId || 'local', source, sessionId, requestId }) : null
      if (!receipt) {
        fail(404, 'RECEIPT_NOT_FOUND', '没有这个请求编号的回执')
        return
      }
      sendJson(res, 200, { ok: true, ...receiptsStore.public(receipt) })
      return
    }
    // 手机端：一次上传多个文件/图片并合并成同一条消息发送到当前 DSH 会话。
    // 帧格式 DSM2：magic(4) + metaLen(4, BE) + meta JSON + 按 files 顺序拼接的原始字节。
    if (method === 'POST' && url.pathname === '/api/mobile/send-attachments') {
      if (!perms.send) {
        fail(403, 'FORBIDDEN', '该设备没有发送权限（请在电脑端把设备权限改为「可发送」）')
        drainRequest(req)
        return
      }
      const totalLength = Number(req.headers['content-length'])
      if (!Number.isFinite(totalLength) || totalLength <= 0) {
        fail(400, 'LENGTH_REQUIRED', '附件上传需要 Content-Length')
        drainRequest(req)
        return
      }
      if (totalLength > MAX_ATTACHMENT_BYTES + MAX_MULTI_META + 16) {
        drainRequest(req)
        fail(413, 'UPLOAD_TOO_LARGE', `附件总大小过大（上限 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB）`)
        return
      }
      const framed = await readUploadPrefix(req, 'DSM2', MAX_MULTI_META)
      if (!framed.ok) {
        drainRequest(req)
        fail(framed.code === 'UPLOAD_TOO_LARGE' ? 413 : 400, framed.code, framed.error)
        return
      }
      let receipt = null
      try {
        const meta = framed.meta
        const source = meta.source === 'codex' ? 'codex' : (meta.source === 'dsh' ? 'dsh' : '')
        const sessionId = typeof meta.sessionId === 'string' ? meta.sessionId : ''
        const text = typeof meta.text === 'string' ? meta.text.trim() : ''
        const requestId = typeof meta.clientRequestId === 'string' ? meta.clientRequestId.trim() : ''
        const rawFiles = Array.isArray(meta.files) ? meta.files : []
        if (source !== 'dsh') {
          fail(400, 'UNSUPPORTED_SOURCE', '目前只支持向 DSH 会话上传附件；Codex 会话暂不支持')
          drainRequest(req)
          return
        }
        if (!/^session-[A-Za-z0-9-]{6,}$/.test(sessionId)) {
          fail(400, 'INVALID_SESSION_ID', '会话 ID 格式不正确')
          drainRequest(req)
          return
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,120}$/.test(requestId)) {
          fail(400, 'INVALID_REQUEST_ID', '缺少或非法的客户端请求编号 clientRequestId')
          drainRequest(req)
          return
        }
        if (text.length > 16000 || text.includes('\u0000')) {
          fail(400, 'INVALID_TEXT', '文字说明过长或包含非法字符')
          drainRequest(req)
          return
        }
        if (rawFiles.length < 1 || rawFiles.length > MAX_ATTACHMENTS) {
          fail(400, 'INVALID_ATTACHMENT_COUNT', `一次最多发送 ${MAX_ATTACHMENTS} 个附件`)
          drainRequest(req)
          return
        }
        const files = []
        let totalBytes = 0
        for (const raw of rawFiles) {
          if (!raw || typeof raw !== 'object') {
            fail(400, 'INVALID_ATTACHMENT', '附件描述不合法')
            drainRequest(req)
            return
          }
          const kind = raw.kind === 'image' ? 'image' : 'file'
          const mediaType = typeof raw.mediaType === 'string' ? raw.mediaType.trim().toLowerCase() : ''
          let name = typeof raw.name === 'string' ? raw.name.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f"]/g, '_').trim() : ''
          if (!name) name = kind === 'image' ? 'photo' : 'file'
          name = name.slice(0, 180)
          const rawBytes = Number(raw.bytes)
          if (!Number.isInteger(rawBytes) || rawBytes <= 0 || rawBytes > MAX_ATTACHMENT_BYTES) {
            fail(400, 'INVALID_ATTACHMENT', '附件大小不合法')
            drainRequest(req)
            return
          }
          if (kind === 'image' && !IMAGE_MEDIA_TYPES.has(mediaType)) {
            fail(400, 'UNSUPPORTED_IMAGE_TYPE', '只支持 PNG / JPEG / WebP / GIF 图片；其他格式请按文件上传')
            drainRequest(req)
            return
          }
          if (kind === 'image' && rawBytes > 50 * 1024 * 1024) {
            fail(413, 'IMAGE_TOO_LARGE', '单张图片不能超过 50 MB')
            drainRequest(req)
            return
          }
          totalBytes += rawBytes
          files.push({ kind, name, mediaType, bytes: rawBytes })
        }
        if (totalBytes > MAX_ATTACHMENT_BYTES) {
          fail(413, 'UPLOAD_TOO_LARGE', `附件总大小过大（上限 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB）`)
          drainRequest(req)
          return
        }
        if (totalLength !== framed.prefixLength + totalBytes) {
          fail(400, 'UPLOAD_LENGTH_MISMATCH', '附件总字节数与声明不一致')
          drainRequest(req)
          return
        }
        const identity = { deviceId: deviceId || 'local', source, sessionId, requestId }
        const fingerprint = sha256Text(JSON.stringify({ text, files }))
        const existing = receiptsStore ? receiptsStore.get(identity) : null
        if (existing) {
          if (existing.textHash !== fingerprint) {
            fail(409, 'REQUEST_CONFLICT', '同一个请求编号对应了不同内容')
            drainRequest(req)
            return
          }
          if (existing.state === 'pending') {
            fail(409, 'REQUEST_IN_PROGRESS', '同一个请求正在处理中，请稍候重试')
            drainRequest(req)
            return
          }
          sendJson(res, 200, {
            ok: existing.state !== 'failed',
            accepted: existing.state === 'queued' || existing.state === 'accepted' || existing.state === 'delivered',
            ...receiptsStore.public(existing),
          })
          drainRequest(req)
          return
        }
        receipt = receiptsStore ? receiptsStore.create({ ...identity, text, textHash: fingerprint }) : null
        let bridgePrefix
        try {
          bridgePrefix = buildDsm2Prefix({
            sessionId,
            requestId,
            text,
            files: files.map((file) => ({ kind: file.kind, name: file.name, mediaType: file.mediaType, bytes: file.bytes })),
          })
        } catch (error) {
          fail(400, 'UPLOAD_META_TOO_LARGE', error && error.message ? error.message : '附件元数据过大')
          drainRequest(req)
          return
        }
        let streamOpened = false
        const openStream = () => {
          if (streamOpened) throw Object.assign(new Error('上传流不可重复使用'), { code: 'STREAM_REUSED' })
          streamOpened = true
          return Readable.from((async function* () {
            yield bridgePrefix
            yield* framedFileChunks(framed.iterator, framed.leftover, totalBytes)
          })())
        }
        let result
        try {
          result = await sendDshAttachmentsViaBridge({
            appDataDir: appDataDir(),
            dshHome: currentDshHome(),
            bridgeFile: path.join(currentDshHome(), 'monitor-bridge.json'),
            contentLength: bridgePrefix.length + totalBytes,
            openStream,
          })
        } catch (error) {
          result = { ok: false, code: 'SEND_FAILED', error: error && error.message ? error.message : String(error) }
        }
        if (receipt) {
          if (result.ok) {
            receiptsStore.update(receipt, { state: 'queued', messageId: result.messageId || requestId, via: result.via || 'dsh-bridge' })
          } else {
            const state = result.code === 'BRIDGE_TIMEOUT' || result.code === 'UNKNOWN_DELIVERY' ? 'unknown' : 'failed'
            receiptsStore.update(receipt, { state, error: result.error || '上传发送失败' })
          }
        }
        sendJson(res, result.ok ? 200 : 400, {
          ok: Boolean(result.ok),
          accepted: Boolean(result.accepted),
          requestId,
          state: receipt ? receipt.state : (result.ok ? 'queued' : 'failed'),
          messageId: receipt ? receipt.messageId : (result.messageId || null),
          via: result.via || null,
          kind: 'multi',
          attachments: result.attachments || [],
          receipts: result.receipts || [],
          code: result.code || '',
          error: result.error || '',
        })
        if (!result.ok) drainRequest(req)
      } catch (error) {
        if (receipt) {
          receiptsStore.update(receipt, { state: 'failed', error: error && error.message ? error.message : String(error) })
        }
        if (!res.writableEnded) {
          sendJson(res, 500, { ok: false, code: 'UPLOAD_FAILED', error: error && error.message ? error.message : String(error) })
        }
        drainRequest(req)
      }
      return
    }
    // 手机端：上传一个文件/图片并发送到当前 DSH 会话（原始字节流 + 元数据前缀帧；旧版 App 仍兼容）
    if (method === 'POST' && url.pathname === '/api/mobile/send-attachment') {
      if (!perms.send) {
        fail(403, 'FORBIDDEN', '该设备没有发送权限（请在电脑端把设备权限改为「可发送」）')
        drainRequest(req)
        return
      }
      const totalLength = Number(req.headers['content-length'])
      if (!Number.isFinite(totalLength) || totalLength <= 0) {
        fail(400, 'LENGTH_REQUIRED', '附件上传需要 Content-Length')
        drainRequest(req)
        return
      }
      if (totalLength > MAX_ATTACHMENT_BYTES + MAX_ATTACHMENT_META + 16) {
        drainRequest(req)
        fail(413, 'UPLOAD_TOO_LARGE', `附件过大（上限 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB）`)
        return
      }
      const framed = await readUploadPrefix(req)
      if (!framed.ok) {
        drainRequest(req)
        fail(framed.code === 'UPLOAD_TOO_LARGE' ? 413 : 400, framed.code, framed.error)
        return
      }
      let receipt = null
      try {
        const meta = framed.meta
        const source = meta.source === 'codex' ? 'codex' : (meta.source === 'dsh' ? 'dsh' : '')
        const sessionId = typeof meta.sessionId === 'string' ? meta.sessionId : ''
        const kind = meta.kind === 'image' ? 'image' : 'file'
        const mediaType = typeof meta.mediaType === 'string' ? meta.mediaType.trim().toLowerCase() : ''
        const text = typeof meta.text === 'string' ? meta.text.trim() : ''
        const requestId = typeof meta.clientRequestId === 'string' ? meta.clientRequestId.trim() : ''
        let name = typeof meta.name === 'string' ? meta.name.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f"]/g, '_').trim() : ''
        if (!name) name = kind === 'image' ? 'photo' : 'file'
        name = name.slice(0, 180)
        if (source !== 'dsh') {
          fail(400, 'UNSUPPORTED_SOURCE', '目前只支持向 DSH 会话上传附件；Codex 会话暂不支持')
          drainRequest(req)
          return
        }
        if (!/^session-[A-Za-z0-9-]{6,}$/.test(sessionId)) {
          fail(400, 'INVALID_SESSION_ID', '会话 ID 格式不正确')
          drainRequest(req)
          return
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,120}$/.test(requestId)) {
          fail(400, 'INVALID_REQUEST_ID', '缺少或非法的客户端请求编号 clientRequestId')
          drainRequest(req)
          return
        }
        if (text.length > 16000 || text.includes('\u0000')) {
          fail(400, 'INVALID_TEXT', '文字说明过长或包含非法字符')
          drainRequest(req)
          return
        }
        // 说明文字通过桥的 URL 查询参数传递；为避开 Node 默认 16KB 请求行上限，留出安全余量。
        if (text && encodeURIComponent(text).length > 12000) {
          fail(400, 'CAPTION_TOO_LONG', '附件消息的文字说明太长（约 1300 个汉字以内），请把长文单独作为一条文字消息发送')
          drainRequest(req)
          return
        }
        if (kind === 'image' && !IMAGE_MEDIA_TYPES.has(mediaType)) {
          fail(400, 'UNSUPPORTED_IMAGE_TYPE', '只支持 PNG / JPEG / WebP / GIF 图片；其他格式请按文件上传')
          drainRequest(req)
          return
        }
        const fileLength = totalLength - framed.prefixLength
        if (fileLength <= 0) {
          fail(400, 'EMPTY_ATTACHMENT', '附件内容为空')
          drainRequest(req)
          return
        }
        if (fileLength > MAX_ATTACHMENT_BYTES) {
          fail(413, 'UPLOAD_TOO_LARGE', `附件过大（上限 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB）`)
          drainRequest(req)
          return
        }
        const identity = { deviceId: deviceId || 'local', source, sessionId, requestId }
        const fingerprint = sha256Text(JSON.stringify({
          text,
          kind,
          name,
          mediaType: kind === 'image' ? mediaType : '',
          bytes: fileLength,
        }))
        const existing = receiptsStore ? receiptsStore.get(identity) : null
        if (existing) {
          if (existing.textHash !== fingerprint) {
            fail(409, 'REQUEST_CONFLICT', '同一个请求编号对应了不同内容')
            drainRequest(req)
            return
          }
          if (existing.state === 'pending') {
            fail(409, 'REQUEST_IN_PROGRESS', '同一个请求正在处理中，请稍候重试')
            drainRequest(req)
            return
          }
          sendJson(res, 200, {
            ok: existing.state !== 'failed',
            accepted: existing.state === 'queued' || existing.state === 'accepted' || existing.state === 'delivered',
            ...receiptsStore.public(existing),
          })
          drainRequest(req)
          return
        }
        receipt = receiptsStore ? receiptsStore.create({ ...identity, text, textHash: fingerprint }) : null
        let streamOpened = false
        const openStream = () => {
          if (streamOpened) throw Object.assign(new Error('上传流不可重复使用'), { code: 'STREAM_REUSED' })
          streamOpened = true
          return Readable.from(framedFileChunks(framed.iterator, framed.leftover, fileLength))
        }
        let result
        try {
          result = await sendDshAttachmentViaBridge({
            appDataDir: appDataDir(),
            dshHome: currentDshHome(),
            bridgeFile: path.join(currentDshHome(), 'monitor-bridge.json'),
            sessionId,
            text,
            requestId,
            kind,
            name,
            mediaType,
            contentLength: fileLength,
            openStream,
          })
        } catch (error) {
          result = { ok: false, code: 'SEND_FAILED', error: error && error.message ? error.message : String(error) }
        }
        if (receipt) {
          if (result.ok) {
            receiptsStore.update(receipt, { state: 'queued', messageId: result.messageId || requestId, via: result.via || 'dsh-bridge' })
          } else {
            const state = result.code === 'BRIDGE_TIMEOUT' || result.code === 'UNKNOWN_DELIVERY' ? 'unknown' : 'failed'
            receiptsStore.update(receipt, { state, error: result.error || '上传发送失败' })
          }
        }
        const status = result.ok ? 200 : 400
        sendJson(res, status, {
          ok: Boolean(result.ok),
          accepted: Boolean(result.accepted),
          requestId,
          state: receipt ? receipt.state : (result.ok ? 'queued' : 'failed'),
          messageId: receipt ? receipt.messageId : (result.messageId || null),
          via: result.via || null,
          kind,
          attachment: result.attachment || null,
          code: result.code || '',
          error: result.error || '',
        })
        // 如果桥在读取请求体之前就失败了，把剩余请求体排空，避免连接悬挂。
        if (!result.ok) drainRequest(req)
      } catch (error) {
        if (receipt) {
          receiptsStore.update(receipt, { state: 'failed', error: error && error.message ? error.message : String(error) })
        }
        if (!res.writableEnded) {
          sendJson(res, 500, { ok: false, code: 'UPLOAD_FAILED', error: error && error.message ? error.message : String(error) })
        }
        drainRequest(req)
      }
      return
    }
    // 手机端：给对应会话发消息（仅文本；投递回执 ≠ 模型已回复）
    if (method === 'POST' && url.pathname === '/api/mobile/send') {
      if (!perms.send) {
        fail(403, 'FORBIDDEN', '该设备没有发送权限（请在电脑端把设备权限改为「可发送」）')
        return
      }
      const body = await readJsonBody(req)
      const source = body && body.source === 'codex' ? 'codex' : (body && body.source === 'dsh' ? 'dsh' : '')
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      const text = typeof body?.text === 'string' ? body.text : ''
      const requestId = typeof body?.clientRequestId === 'string' ? body.clientRequestId.trim() : ''
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,120}$/.test(requestId)) {
        fail(400, 'INVALID_REQUEST_ID', '缺少或非法的客户端请求编号 clientRequestId')
        return
      }
      const checked = validateSendRequest({ source, sessionId, text })
      if (!checked.ok) {
        sendJson(res, 400, checked)
        return
      }
      const identity = { deviceId: deviceId || 'local', source, sessionId, requestId }
      const existing = receiptsStore ? receiptsStore.get(identity) : null
      if (existing) {
        if (existing.textHash !== sha256Text(checked.text)) {
          fail(409, 'REQUEST_CONFLICT', '同一个请求编号对应了不同内容')
          return
        }
        sendJson(res, 200, {
          ok: existing.state !== 'failed',
          accepted: existing.state === 'queued' || existing.state === 'accepted' || existing.state === 'delivered',
          ...receiptsStore.public(existing),
        })
        return
      }
      // 从完整会话索引（含空闲会话）确认工作目录；无效则停止发送
      const known = resolveKnownSession(source, sessionId)
      if (source === 'codex' && (!known || !known.cwd)) {
        fail(400, 'SESSION_NOT_FOUND', '找不到该 Codex 会话或其工作目录，已停止发送')
        return
      }
      let cwd = known?.cwd
      if (source === 'codex' && cwd) {
        try {
          if (!fs.statSync(cwd).isDirectory()) cwd = ''
        } catch {
          cwd = ''
        }
        if (!cwd) {
          fail(400, 'SESSION_DIR_UNAVAILABLE', 'Codex 会话的工作目录已不存在，已停止发送，请重新定位')
          return
        }
      }
      const receipt = receiptsStore ? receiptsStore.create({ ...identity, text: checked.text }) : null
      let result
      try {
        result = await getSender().send({ source, sessionId, text: checked.text, cwd, requestId })
      } catch (error) {
        result = { ok: false, code: 'SEND_FAILED', error: error && error.message ? error.message : String(error) }
      }
      if (receipt) {
        if (result.ok) {
          const state = result.via === 'dsh-bridge' ? 'queued' : 'accepted'
          receiptsStore.update(receipt, { state, messageId: result.messageId || null, via: result.via || null })
        } else {
          const state = result.code === 'BRIDGE_TIMEOUT' || result.code === 'UNKNOWN_DELIVERY' ? 'unknown' : 'failed'
          receiptsStore.update(receipt, { state, error: result.error || '发送失败' })
        }
      }
      const status = result.ok ? 200 : result.code === 'SESSION_BUSY' ? 409 : 400
      sendJson(res, status, {
        ok: result.ok,
        accepted: Boolean(result.accepted),
        requestId,
        state: receipt ? receipt.state : (result.ok ? 'accepted' : 'failed'),
        messageId: receipt ? receipt.messageId : (result.messageId || null),
        via: result.via || null,
        code: result.code || '',
        error: result.error || '',
      })
      return
    }
    if (method === 'GET' && url.pathname === '/api/events') {
      if (!requireLocal()) return
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(': connected\n\n')
      sseClients.add(res)
      if (lastSnapshot !== null) {
        res.write(`event: snapshot\ndata: ${JSON.stringify(lastSnapshot)}\n\n`)
      }
      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n')
        } catch {
          /* ignore */
        }
      }, 15000)
      req.on('close', () => {
        clearInterval(heartbeat)
        sseClients.delete(res)
      })
      return
    }
    if (method === 'POST' && url.pathname === '/api/choose-root') {
      if (!requireLocal()) return
      const result = await chooseRootDialog()
      sendJson(res, 200, result)
      return
    }
    if (method === 'POST' && url.pathname === '/api/open-root') {
      if (!requireLocal()) return
      if (sessionsRoot) {
        try {
          spawn('explorer.exe', [sessionsRoot], { detached: true, stdio: 'ignore' }).unref()
        } catch {
          /* ignore */
        }
      }
      sendJson(res, 200, { ok: true })
      return
    }
    if (method === 'GET' && url.pathname === '/api/prefs') {
      if (!requireLocal()) return
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port : DEFAULT_PORT
      sendJson(res, 200, {
        openAtLogin: isAutostartEnabled(),
        version,
        sessionsRoot,
        port,
        pairing: { urls: networkUrls(port), serverName: os.hostname() },
      })
      return
    }
    if (method === 'POST' && url.pathname === '/api/prefs') {
      if (!requireLocal()) return
      const body = await readJsonBody(req)
      if (body && body.openAtLogin !== undefined) setAutostart(Boolean(body.openAtLogin))
      sendJson(res, 200, { openAtLogin: isAutostartEnabled() })
      return
    }
    if (method === 'POST' && url.pathname === '/api/quit') {
      if (!requireLocal()) return
      sendJson(res, 200, { ok: true })
      setTimeout(() => shutdown(0), 100)
      return
    }
    // ---- 本机配对管理：签发一次性配对码、查看设备、逐台授权/撤销 ----
    if (method === 'POST' && url.pathname === '/api/pairing/code') {
      if (!requireLocal()) return
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port : DEFAULT_PORT
      const issued = devicesStore ? devicesStore.issueCode(120000) : null
      if (!issued) {
        fail(503, 'NOT_READY', '服务未就绪')
        return
      }
      sendJson(res, 200, { ok: true, ...issued, serverName: os.hostname(), urls: networkUrls(port) })
      return
    }
    if (method === 'GET' && url.pathname === '/api/devices') {
      if (!requireLocal()) return
      sendJson(res, 200, { ok: true, devices: devicesStore ? devicesStore.list() : [] })
      return
    }
    if (method === 'POST' && url.pathname === '/api/devices/role') {
      if (!requireLocal()) return
      const body = await readJsonBody(req)
      const result = devicesStore
        ? devicesStore.setRole(String(body?.id || ''), String(body?.role || ''))
        : { ok: false, code: 'NOT_READY', error: '服务未就绪' }
      sendJson(res, result.ok ? 200 : 400, result)
      return
    }
    if (method === 'POST' && url.pathname === '/api/devices/revoke') {
      if (!requireLocal()) return
      const body = await readJsonBody(req)
      const result = devicesStore
        ? devicesStore.revoke(String(body?.id || ''))
        : { ok: false, code: 'NOT_READY', error: '服务未就绪' }
      sendJson(res, result.ok ? 200 : 400, result)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
  })
  return server
}

function serveFile(res, file) {
  fs.readFile(file, (error, data) => {
    if (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    const ext = path.extname(file).toLowerCase()
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    })
    res.end(data)
  })
}

function shutdown(code) {
  try {
    if (worker) worker.terminate()
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(endpointFile(), { force: true })
  } catch {
    /* ignore */
  }
  process.exit(code)
}

export function endpointFile() {
  return path.join(appDataDir(), 'endpoint.json')
}

/**
 * 启动服务：返回 { url, port, token, server }，调用方负责打开浏览器/处理重复实例。
 */
export async function startServer({ port = DEFAULT_PORT, version = '0.0.0' } = {}) {
  // 子进程（PowerShell 对话框、Edge 窗口）需要一个可写的临时目录
  try {
    const tmp = path.join(appDataDir(), 'tmp')
    fs.mkdirSync(tmp, { recursive: true })
    process.env.TMP = tmp
    process.env.TEMP = tmp
  } catch {
    /* 保持原环境 */
  }
  const config = loadConfig()
  initServices()
  // 稳定令牌：手机 App 配对用，保存在 .data/config.json（不进仓库）
  let token = typeof config.apiToken === 'string' && config.apiToken.length >= 16 ? config.apiToken : ''
  if (!token) {
    token = crypto.randomBytes(16).toString('hex')
    saveConfig({ apiToken: token })
  }
  // 绑定全部网卡，手机才能通过局域网 / Tailscale 连进来（仍要令牌）
  const bindHost = typeof config.bindHost === 'string' && config.bindHost ? config.bindHost : '0.0.0.0'
  const server = createHttpServer(token, version)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, bindHost, () => resolve())
  })
  const actualPort = server.address().port
  try {
    fs.mkdirSync(appDataDir(), { recursive: true })
    fs.writeFileSync(endpointFile(), JSON.stringify({ port: actualPort, token, pid: process.pid, startedAt: Date.now() }))
  } catch (error) {
    console.error('[endpoint] write failed:', error && error.message)
  }
  startScanner()
  const url = `http://127.0.0.1:${actualPort}/?t=${token}`
  return { url, port: actualPort, token, server }
}

export { formatDuration }
