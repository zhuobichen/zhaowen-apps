const jsonFetch = async (url, options) => {
  const res = await fetch(url, options)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

const api = {
  getSnapshot: () => jsonFetch('/api/snapshot'),
  onSnapshot: (callback) => {
    const source = new EventSource('/api/events')
    source.addEventListener('snapshot', (event) => {
      try {
        callback(JSON.parse(event.data))
      } catch {
        /* ignore malformed frame */
      }
    })
    return () => source.close()
  },
  fetchHistory: (source, sessionId, limit = 60, before = 0) => {
    const q = `/api/mobile/history?source=${encodeURIComponent(source)}&sessionId=${encodeURIComponent(sessionId)}&limit=${limit}`
      + (before > 0 ? `&before=${before}` : '')
    return jsonFetch(q)
  },
  sendMessage: async (source, sessionId, text, clientRequestId) => {
    const res = await fetch('/api/mobile/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source, sessionId, text, clientRequestId }),
    })
    let body = {}
    try {
      body = await res.json()
    } catch {
      /* ignore non-JSON error page */
    }
    if (!res.ok && body && !body.error) body.error = `HTTP ${res.status}`
    if (!res.ok) return { ok: false, error: (body && body.error) || `HTTP ${res.status}`, code: (body && body.code) || '' }
    return body
  },
  sendStatus: (source, sessionId, requestId) =>
    jsonFetch(`/api/mobile/send-status?source=${encodeURIComponent(source)}&sessionId=${encodeURIComponent(sessionId)}&requestId=${encodeURIComponent(requestId)}`),
  fileInfo: (source, sessionId, ref) => {
    const params = new URLSearchParams({ source, sessionId })
    if (ref && ref.attachmentId) params.set('attachmentId', ref.attachmentId)
    else if (ref && ref.path) params.set('path', ref.path)
    return jsonFetch(`/api/mobile/file-info?${params.toString()}`)
  },
  fetchModels: (source, sessionId) =>
    jsonFetch(`/api/mobile/models?source=${encodeURIComponent(source)}&sessionId=${encodeURIComponent(sessionId)}`),
  selectModel: (source, sessionId, provider, model, reasoningEffort) =>
    jsonFetch('/api/mobile/select-model', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source, sessionId, provider, model, reasoningEffort: reasoningEffort || '' }),
    }),
  getDevices: () => jsonFetch('/api/devices'),
  issuePairingCode: () => jsonFetch('/api/pairing/code', { method: 'POST' }),
  setDeviceRole: (id, role) =>
    jsonFetch('/api/devices/role', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, role }),
    }),
  revokeDevice: (id) =>
    jsonFetch('/api/devices/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    }),
  chooseRoot: () => jsonFetch('/api/choose-root', { method: 'POST' }),
  openRoot: () => jsonFetch('/api/open-root', { method: 'POST' }),
  getPrefs: () => jsonFetch('/api/prefs'),
  setOpenAtLogin: (enabled) =>
    jsonFetch('/api/prefs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ openAtLogin: Boolean(enabled) }),
    }).then((result) => result.openAtLogin),
}

const el = (tag, className, text) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = text
  return node
}

const $ = (id) => document.getElementById(id)

let snapshot = null
let activeSource = 'dsh'
try {
  const saved = window.localStorage.getItem('dsm.source')
  if (saved === 'dsh' || saved === 'codex') activeSource = saved
} catch {
  /* ignore */
}
let detail = null
let listSignature = ''
const collapsedWorkspaces = new Set()
const filteredCollapsed = new Set()
const groupLimits = new Map()
let searchQuery = ''
let onlyAbnormal = false
let lastOpenedRowKey = null
let eventsSource = null
let pairCodeTimer = null
let pairCodeInfo = null
const groupLimitDefault = 50
let detailHistoryTimer = null
let detailTickTimer = null
let detailSignature = ''
let desktopDownload = null
let settingsOpen = false
const seenCompletions = new Set()
let completionBaselineReady = false

try {
  const saved = JSON.parse(window.localStorage.getItem('dsm.collapsed.v1') || '[]')
  if (Array.isArray(saved)) for (const key of saved) if (typeof key === 'string') collapsedWorkspaces.add(key)
} catch {
  /* ignore */
}

function saveCollapsed() {
  try {
    window.localStorage.setItem('dsm.collapsed.v1', JSON.stringify([...collapsedWorkspaces]))
  } catch {
    /* ignore */
  }
}

function scanInfo() {
  const scan = snapshot && snapshot.scan ? snapshot.scan : null
  return {
    ok: scan ? scan.ok !== false : true,
    lastSuccessAt: scan && Number(scan.lastSuccessAt) ? Number(scan.lastSuccessAt) : 0,
    error: scan && scan.error ? String(scan.error) : '',
  }
}

const SYNC_STALE_MS = 15000

function isStale() {
  const scan = scanInfo()
  return !scan.lastSuccessAt || Date.now() - scan.lastSuccessAt > SYNC_STALE_MS
}

function clockText(ts) {
  const d = new Date(ts)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function updateSyncUi() {
  const pill = $('state-pill')
  const pillText = $('state-pill-text')
  if (!pill || !pillText) return
  const scan = scanInfo()
  const now = Date.now()
  let text = '正在读取…'
  let stale = false
  if (!scan.lastSuccessAt) {
    text = '正在读取…'
    stale = Boolean(snapshot)
  } else if (now - scan.lastSuccessAt > SYNC_STALE_MS) {
    text = `数据停留在 ${clockText(scan.lastSuccessAt)}`
    stale = true
  } else {
    text = `已同步 · ${clockText(scan.lastSuccessAt)}`
  }
  pill.classList.remove('idle', 'active', 'stale')
  pill.classList.add(stale ? 'stale' : scan.lastSuccessAt ? 'active' : 'idle')
  if (pillText.textContent !== text) pillText.textContent = text
  pill.title = stale
    ? `超过 ${SYNC_STALE_MS / 1000} 秒没有新扫描（${scan.error || '电脑端扫描停滞'}）`
    : '同步状态'
  const bar = $('stale-bar')
  if (bar) {
    bar.hidden = !stale || !snapshot
    if (!bar.hidden) {
      const staleText = scan.lastSuccessAt
        ? `数据停留在 ${clockText(scan.lastSuccessAt)}${scan.error ? `（${scan.error}）` : ''} · 已暂停发送，列表保持旧内容`
        : '正在读取会话数据…'
      if ($('stale-text').textContent !== staleText) $('stale-text').textContent = staleText
    }
  }
  updateComposerState()
}

/* ---------------- 格式化 ---------------- */

function pad2(n) {
  return String(n).padStart(2, '0')
}

function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return ''
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分 ${sec % 60} 秒`
  const hour = Math.floor(min / 60)
  return `${hour} 小时 ${min % 60} 分`
}

function formatClock(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}:${pad2(sec % 60)}`
  const hour = Math.floor(min / 60)
  return `${hour}:${pad2(min % 60)}:${pad2(sec % 60)}`
}

function formatRelative(ts, now) {
  const diff = Math.max(0, now - ts)
  if (diff < 5000) return '刚刚'
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  const d = new Date(ts)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

function sourceLabel(source) {
  return source === 'codex' ? 'Codex' : 'DSH'
}

function kindLabel(reason) {
  if (reason === 'completed') return '会话完成'
  if (reason === 'error') return '会话出错'
  if (reason === 'aborted' || reason === 'interrupted') return '会话中断'
  return '会话结束'
}

/* ---------------- 轻量 Markdown → DOM（全部用 textContent，防注入） ---------------- */

function appendInline(parent, text) {
  const s = String(text || '')
  let i = 0
  const n = s.length
  let buffer = ''
  const flush = () => {
    if (buffer) {
      parent.appendChild(document.createTextNode(buffer))
      buffer = ''
    }
  }
  while (i < n) {
    const c = s[i]
    if (c === '\\' && i + 1 < n) {
      buffer += s[i + 1]
      i += 2
      continue
    }
    if (c === '`') {
      const end = s.indexOf('`', i + 1)
      if (end > i + 1) {
        flush()
        const code = el('code', 'md-inline-code', s.slice(i + 1, end))
        parent.appendChild(code)
        i = end + 1
        continue
      }
    }
    if ((c === '*' || c === '_') && s[i + 1] === c) {
      const marker = c + c
      const end = s.indexOf(marker, i + 2)
      if (end > i + 2) {
        flush()
        const strong = el('strong')
        appendInline(strong, s.slice(i + 2, end))
        parent.appendChild(strong)
        i = end + 2
        continue
      }
    }
    if (c === '~' && s[i + 1] === '~') {
      const end = s.indexOf('~~', i + 2)
      if (end > i + 2) {
        flush()
        const del = el('del')
        appendInline(del, s.slice(i + 2, end))
        parent.appendChild(del)
        i = end + 2
        continue
      }
    }
    if (c === '*' || (c === '_' && (i === 0 || !/[A-Za-z0-9\u4e00-\u9fa5]/.test(s[i - 1])))) {
      let end = -1
      for (let j = i + 1; j < n; j++) {
        if (s[j] !== c) continue
        if (c === '_' && j > 0 && j + 1 < n && /[A-Za-z0-9\u4e00-\u9fa5]/.test(s[j - 1]) && /[A-Za-z0-9\u4e00-\u9fa5]/.test(s[j + 1])) continue
        if (s[j - 1] !== ' ') { end = j; break }
      }
      if (end > i + 1) {
        flush()
        const em = el('em')
        appendInline(em, s.slice(i + 1, end))
        parent.appendChild(em)
        i = end + 1
        continue
      }
    }
    if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      const image = c === '!'
      const open = image ? i + 1 : i
      const closeLabel = s.indexOf(']', open + 1)
      if (closeLabel > open && s[closeLabel + 1] === '(') {
        const closeUrl = s.indexOf(')', closeLabel + 2)
        if (closeUrl > closeLabel + 1) {
          flush()
          const label = s.slice(open + 1, closeLabel) || (image ? '图片' : '链接')
          const url = s.slice(closeLabel + 2, closeUrl).trim()
          const cleanUrl = url.startsWith('<') && url.endsWith('>') ? url.slice(1, -1).trim() : url
          if (/^https?:\/\//i.test(cleanUrl)) {
            const a = el('a', 'md-link', label)
            a.href = cleanUrl
            a.target = '_blank'
            a.rel = 'noreferrer noopener'
            parent.appendChild(a)
          } else if (detail && /^(?:[A-Za-z]:[\\/]|\\\\|\/|file:)/i.test(cleanUrl)) {
            const a = el('a', 'md-link', label)
            a.href = '#'
            a.title = '通过文件传输通道下载'
            a.addEventListener('click', (event) => {
              event.preventDefault()
              downloadDetailFile({ path: cleanUrl, name: label })
            })
            parent.appendChild(a)
          } else {
            parent.appendChild(document.createTextNode(label))
          }
          i = closeUrl + 1
          continue
        }
      }
    }
    buffer += c
    i++
  }
  flush()
}

function renderMarkdown(text) {
  const frag = document.createDocumentFragment()
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  let i = 0
  while (i < lines.length) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (trimmed.startsWith('```')) {
      const codeLines = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const pre = el('pre', 'md-code')
      pre.appendChild(el('code', '', codeLines.join('\n')))
      frag.appendChild(pre)
      continue
    }
    if (trimmed.startsWith('|') && trimmed.includes('|')) {
      const tableLines = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const row = lines[i].trim()
        if (!/^[|\s:.-]+$/.test(row)) tableLines.push(row)
        i++
      }
      const pre = el('pre', 'md-code md-table')
      pre.appendChild(el('code', '', tableLines.join('\n')))
      frag.appendChild(pre)
      continue
    }
    if (!trimmed) {
      i++
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (h) {
      const level = Math.min(4, h[1].length)
      const node = el(`h${level}`, `md-h md-h${level}`)
      appendInline(node, h[2])
      frag.appendChild(node)
      i++
      continue
    }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(trimmed)) {
      frag.appendChild(el('hr', 'md-hr'))
      i++
      continue
    }
    if (trimmed.startsWith('>')) {
      const quote = el('blockquote', 'md-quote')
      let content = trimmed.slice(1)
      if (content.startsWith(' ')) content = content.slice(1)
      appendInline(quote, content)
      frag.appendChild(quote)
      i++
      continue
    }
    if (/^\s*[-*+]\s+/.test(raw)) {
      const ul = el('ul', 'md-list')
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const li = el('li')
        appendInline(li, lines[i].replace(/^\s*[-*+]\s+/, ''))
        ul.appendChild(li)
        i++
      }
      frag.appendChild(ul)
      continue
    }
    if (/^\s*\d+[.)]\s+/.test(raw)) {
      const ol = el('ol', 'md-list md-ol')
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        const li = el('li')
        appendInline(li, lines[i].replace(/^\s*\d+[.)]\s+/, ''))
        ol.appendChild(li)
        i++
      }
      frag.appendChild(ol)
      continue
    }
    const p = el('div', 'md-p')
    appendInline(p, raw)
    frag.appendChild(p)
    i++
  }
  return frag
}

/* ---------------- 列表 ---------------- */

const REASON_CHIP = {
  completed: null,
  aborted: { text: '已中止', cls: 'warn' },
  interrupted: { text: '被中断', cls: 'warn' },
  error: { text: '出错', cls: 'bad' },
}

// Each icon is paired with a text state. Keep timestamps in a separate column.
const rowPaths = {
  completed: 'M4.5 10.2 8 13.7 15 6.5',
  warn: 'M10 5.5v5.2M10 14v.2',
  bad: 'm6.5 6.5 7 7m0-7-7 7',
  running: 'M2 10h4l2.5-6 3 12 2.5-6h4',
  idle: 'M5 10h10',
}

function statusIcon(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'row-icon ' + kind)
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', rowPaths[kind])
  svg.appendChild(path)
  return svg
}

function isAbnormal(item) {
  return isQuiet(item) || (item.status === 'completed' && item.reason && item.reason !== 'completed')
}

function matchesFilter(item) {
  if (onlyAbnormal && !isAbnormal(item)) return false
  if (!searchQuery) return true
  return ((item.title || '未命名会话') + ' ' + (item.workspace || '未分组')).toLowerCase().includes(searchQuery)
}

function isQuiet(item) {
  return item.status === 'running' && (item.quietMs > 300000 ||
    (item.lastActivityAt && Date.now() - item.lastActivityAt > 300000))
}

function buildSessionRow(item) {
  const live = item.status === 'running'
  const done = item.status === 'completed'
  const quiet = isQuiet(item)
  const result = REASON_CHIP[item.reason] || (done && isAbnormal(item) ? { text: '异常结束', cls: 'warn' } : null)
  const kind = live ? (quiet ? 'warn' : 'running') : done ? (result?.cls || 'completed') : 'idle'
  const label = live ? (quiet ? '暂无更新' : '运行中') : done ? (result?.text || '已完成') : '空闲'
  const row = el('button', 'row')
  row.type = 'button'
  row.dataset.key = (item.source || 'dsh') + '|' + item.sessionId
  const body = el('span', 'row-body')
  const title = el('span', 'row-title', item.title || '未命名会话')
  title.title = title.textContent
  const meta = el('span', 'row-meta')
  meta.appendChild(el('span', 'result ' + kind, label))
  const add = (text) => {
    if (!text) return
    meta.append(el('span', 'sep', '·'), el('span', '', text))
  }
  if (live) add(item.workspace)
  if (done && item.durationMs != null) add('用时 ' + formatDuration(item.durationMs))
  if (item.childrenCount > 0) {
    const running = item.runningChildren > 0 ? '（' + item.runningChildren + ' 个运行中）' : ''
    add(item.childrenCount + ' 个子代理' + running)
  }
  if (live && item.lastActivityAt) {
    const activity = el('span', 'activity')
    activity.dataset.activity = String(item.lastActivityAt)
    meta.append(el('span', 'sep', '·'), activity)
  }
  body.append(title, meta)
  const side = el('span', 'row-side')
  const time = live ? (item.runningSince || item.lastActivityAt) : (item.endedAt && done ? item.endedAt : item.lastActivityAt)
  if (time) {
    side.dataset[live ? 'since' : 'timestamp'] = String(time)
    const meaning = live ? '开始时间' : done ? '结束时间' : '最后活动'
    side.title = meaning + ' ' + new Date(time).toLocaleString('zh-CN')
  }
  row.append(statusIcon(kind), body, side)
  row.addEventListener('click', () => openDetail(item))
  return row
}

function emptyState(lines) {
  const box = el('div', 'empty')
  for (const line of lines) box.appendChild(el('div', '', line))
  if (searchQuery || onlyAbnormal) {
    const reset = el('button', 'btn', '清除筛选')
    reset.type = 'button'
    reset.addEventListener('click', () => {
      $('search-input').value = ''
      $('chk-abnormal').checked = false
      searchQuery = ''
      onlyAbnormal = false
      resetList()
      $('search-input').focus()
    })
    box.append(reset)
  }
  return box
}

function resetList() {
  filteredCollapsed.clear()
  groupLimits.clear()
  $('main').scrollTop = 0
  listSignature = ''
  if (snapshot) renderSnapshot(snapshot)
}

function sessionsFor(source) {
  if (!snapshot) return []
  let list = []
  // 桌面 SSE 快照字段是 all；手机接口的紧凑字段叫 sessions
  const arr = Array.isArray(snapshot.sessions) ? snapshot.sessions : (Array.isArray(snapshot.all) ? snapshot.all : null)
  if (arr) {
    list = arr.map((s) => ({
      ...s,
      source: s.source || 'dsh',
      status: s.status || (s.running ? 'running' : 'idle'),
    }))
  } else {
    for (const s of snapshot.running || []) list.push({ ...s, status: 'running', source: s.source || 'dsh' })
    for (const s of snapshot.completed || []) list.push({ ...s, status: 'completed', source: s.source || 'dsh' })
  }
  return list.filter((s) => s.source === source)
}

function updateComposerState() {
  const btn = $('detail-send')
  if (!btn) return
  const stale = isStale()
  const blocked = stale || !!(detail && detail.sending)
  btn.disabled = blocked
  btn.title = stale ? '数据已过期，已暂停发送；请先重新连接' : ''
  if (detail && !detail.sending) btn.textContent = stale ? '已暂停' : '发送'
}

function renderSnapshot(next) {
  if (!next) return
  snapshot = next
  updateSyncUi()

  const dshAll = sessionsFor('dsh')
  const codexAll = sessionsFor('codex')
  $('tab-dsh-count').textContent = String(dshAll.length)
  $('tab-codex-count').textContent = String(codexAll.length)
  $('tab-dsh').classList.toggle('active', activeSource === 'dsh')
  $('tab-codex').classList.toggle('active', activeSource === 'codex')
  $('tab-dsh').setAttribute('aria-selected', activeSource === 'dsh' ? 'true' : 'false')
  $('tab-codex').setAttribute('aria-selected', activeSource === 'codex' ? 'true' : 'false')

  $('tab-dsh').tabIndex = activeSource === 'dsh' ? 0 : -1
  $('tab-codex').tabIndex = activeSource === 'codex' ? 0 : -1
  $('main').setAttribute('aria-labelledby', 'tab-' + activeSource)
  const banner = $('banner')
  if (activeSource === 'codex') {
    banner.hidden = true
    $('root-line').title = $('root-line').textContent = next.codexRoot || 'Codex 会话目录'
    $('settings-root').textContent = next.sessionsRoot || '—'
  } else if (!next.sessionsRoot) {
    banner.hidden = false
    $('banner-text').textContent = '请选择 DSH 数据目录（DSH_HOME，或它下面的 sessions 目录）。'
    $('root-line').textContent = '未找到 DSH 会话目录'
    $('root-line').title = ''
    $('settings-root').textContent = '—'
  } else {
    banner.hidden = true
    $('root-line').textContent = next.sessionsRoot
    $('root-line').title = next.sessionsRoot
    $('settings-root').textContent = next.sessionsRoot
  }

  const all = activeSource === 'dsh' ? dshAll : codexAll
  const filtered = all.filter(matchesFilter)
  // 最新的对话排前面；时间相同按稳定编号排序
  const tie = (a, b) => String(a.sessionId || '').localeCompare(String(b.sessionId || ''))
  const running = filtered.filter((s) => s.status === 'running')
    .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0) || tie(a, b))
  const others = filtered.filter((s) => s.status !== 'running')
    .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0) || tie(a, b))
  $('running-count').textContent = String(running.length)
  $('done-count').textContent = String(others.length)

  const filtering = Boolean(searchQuery || onlyAbnormal)
  const folds = filtering ? filteredCollapsed : collapsedWorkspaces
  const sig = `${activeSource}|${searchQuery}|${onlyAbnormal}|${[...folds].sort().join(',')}|${[...groupLimits.entries()].join(',')}|`
    + all.map((s) => `${s.source}:${s.sessionId}:${s.status}:${s.lastActivityAt}:${s.endedAt || 0}:${s.reason || ''}:${s.title}:${s.workspace}:${s.workspaceId || ''}:${s.childrenCount || 0}:${s.runningChildren || 0}:${s.runningSince || 0}:${s.durationMs ?? ''}:${isQuiet(s) ? 1 : 0}`).join('\n')
  if (sig === listSignature) {
    handleCompletions(next.completed || [])
    tick()
    return
  }
  listSignature = sig

  const runningList = $('running-list')
  const doneList = $('done-list')
  const previousKey = document.activeElement?.dataset?.key
  const previousGroup = document.activeElement?.dataset?.group
  const foldBtn = $('fold-all')
  if (!others.length) foldBtn.hidden = true
  foldBtn.onclick = null
  runningList.replaceChildren()
  doneList.replaceChildren()
  $('running-panel').hidden = !running.length && (filtering || !all.length)
  $('running-hint').textContent = running.length ? '已运行' : '当前空闲'
  $('running-panel').classList.toggle('quiet', !running.length)
  for (const item of running) runningList.appendChild(buildSessionRow(item))

  $('h-done').textContent = !filtered.length && filtering ? '筛选结果' : '其他会话'
  if (!others.length) {
    const message = running.length ? '其余会话将在这里显示' : filtering
      ? (searchQuery ? '没有找到符合条件的会话' : '没有异常会话')
      : '还没有检测到 ' + sourceLabel(activeSource) + ' 会话'
    doneList.appendChild(emptyState([message]))
  } else {
    // 按工作区稳定编号分组（组内按最新活动倒序，工作区按组内最新时间倒序）
    const groups = new Map()
    for (const item of others) {
      const id = item.workspaceId || `name:${item.workspace || '未分组'}`
      if (!groups.has(id)) groups.set(id, { id, name: item.workspace || '未分组', items: [] })
      groups.get(id).items.push(item)
    }
    const searching = Boolean(searchQuery)
    const ordered = [...groups.values()]
      .map((group) => {
        group.items.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0) || tie(a, b))
        group.newest = group.items.length ? (group.items[0].lastActivityAt || 0) : 0
        return group
      })
      .sort((a, b) => b.newest - a.newest || String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id)))
    const keys = ordered.map((group) => activeSource + ':' + group.id)
    const expand = keys.every((key) => folds.has(key))
    foldBtn.hidden = ordered.length < 2
    foldBtn.textContent = expand ? '全部展开' : '全部折叠'
    foldBtn.onclick = () => {
      for (const key of keys) {
        if (expand) folds.delete(key)
        else folds.add(key)
      }
      if (!filtering) saveCollapsed()
      renderSnapshot(snapshot)
      foldBtn.focus({ preventScroll: true })
    }
    for (const group of ordered) {
      const key = `${activeSource}:${group.id}`
      const collapsed = folds.has(key)
      const head = el('button', 'ws-head')
      head.type = 'button'
      head.dataset.group = key
      head.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
      head.setAttribute('aria-label', `${group.name}，${group.items.length} 个会话，${collapsed ? '已折叠' : '已展开'}`)
      head.appendChild(el('span', 'ws-caret'))
      head.appendChild(el('span', 'ws-name', group.name))
      head.appendChild(el('span', 'ws-count', String(group.items.length)))
      head.addEventListener('click', () => {
        if (collapsed) folds.delete(key)
        else folds.add(key)
        if (!filtering) saveCollapsed()
        if (snapshot) renderSnapshot(snapshot)
      })
      doneList.appendChild(head)
      if (collapsed) continue
      const body = el('div', 'ws-body')
      const limitKey = `${activeSource}:${group.id}`
      const limit = searching ? group.items.length : (groupLimits.get(limitKey) || groupLimitDefault)
      for (const item of group.items.slice(0, limit)) body.appendChild(buildSessionRow(item))
      if (!searching && group.items.length > limit) {
        const more = el('button', 'btn small more-btn')
        more.type = 'button'
        more.textContent = `显示更多（剩余 ${group.items.length - limit} 条）`
        more.addEventListener('click', () => {
          groupLimits.set(limitKey, limit + groupLimitDefault)
          listSignature = ''
          if (snapshot) renderSnapshot(snapshot)
          const head = [...doneList.querySelectorAll('.ws-head')].find((h) => h.dataset.group === key)
          head?.nextElementSibling?.querySelectorAll('.row')[limit]?.focus()
        })
        body.appendChild(more)
      }
      doneList.appendChild(body)
    }
  }

  if (previousKey || previousGroup) {
    const controls = $('main').querySelectorAll('.row, .ws-head')
    const target = [...controls].find((node) => previousKey
      ? node.dataset.key === previousKey : node.dataset.group === previousGroup)
    target?.focus({ preventScroll: true })
  }
  handleCompletions(next.completed || [])
  tick()
}

/* ---------------- 详情视图 ---------------- */

function stableKey(m) {
  if (m.id) return m.id
  if (m.msgId) return `${m.role}:${m.msgId}`
  return `${m.role}:${m.seq}:${m.at}`
}

function openDetail(item) {
  if (settingsOpen) setSettingsOpen(false)
  cancelDesktopDownload()
  $('detail-download').hidden = true
  lastOpenedRowKey = `${item.source || 'dsh'}|${item.sessionId}`
  detail = {
    source: item.source || 'dsh',
    sessionId: item.sessionId,
    title: item.title || '未命名会话',
    workspace: item.workspace || '',
    messages: new Map(),
    models: null,
    maxSeq: 0,
    pending: [],
    progress: null,
    localEchoes: [],
    reachedStart: false,
    truncated: false,
    loading: false,
    loadingOlder: false,
    sending: false,
    initialized: false,
    banner: '',
    newHint: 0,
  }
  detailSignature = ''
  $('homeView').hidden = true
  $('detailView').hidden = false
  $('detailView').removeAttribute('hidden')
  $('detail-banner').hidden = true
  $('detail-input').value = ''
  $('detail-new-hint').hidden = true
  $('detail-model').hidden = item.source !== 'dsh'
  $('detail-model').textContent = '模型：读取中…'
  $('btn-detail-back').focus()
  updateDetailHeader()
  if (item.source === 'dsh') loadDetailModels()
  updateComposerState()
  renderDetail('bottom')
  loadDetailHistory()
  clearInterval(detailHistoryTimer)
  clearInterval(detailTickTimer)
    detailHistoryTimer = setInterval(() => loadDetailHistory(), 1000)
  detailTickTimer = setInterval(() => {
    if (detail) updateProgressUi()
  }, 1000)
}

function closeDetail() {
  cancelDesktopDownload()
  $('detail-download').hidden = true
  clearInterval(detailHistoryTimer)
  clearInterval(detailTickTimer)
  detailHistoryTimer = null
  detailTickTimer = null
  detail = null
  $('detailView').hidden = true
  $('homeView').hidden = false
  const row = lastOpenedRowKey
    ? [...document.querySelectorAll('#running-list .row, #done-list .row')].find((node) => node.dataset.key === lastOpenedRowKey)
    : null
  if (row) row.focus()
  else {
    const tab = $(activeSource === 'codex' ? 'tab-codex' : 'tab-dsh')
    if (tab) tab.focus()
  }
}

function updateDetailHeader() {
  if (!detail) return
  $('detail-title').textContent = detail.title || detail.sessionId
  const parts = [sourceLabel(detail.source)]
  if (detail.workspace) parts.push(detail.workspace)
  parts.push(isStale() ? '同步已停滞' : '每 1 秒刷新进展')
  $('detail-subtitle').textContent = parts.join(' · ')
}

function modelDisplayName(sel) {
  if (!sel || !sel.model) return '未选择'
  const groups = detail && detail.models && Array.isArray(detail.models.groups) ? detail.models.groups : []
  for (const g of groups) {
    for (const m of g.models || []) {
      if (sel.provider === g.id && sel.model === m.id) {
        let name = m.name || m.id
        if (sel.reasoningEffort && m.reasoning && Array.isArray(m.reasoning.efforts)) {
          const hit = m.reasoning.efforts.find((e) => e.id === sel.reasoningEffort)
          if (hit) name += ` · ${hit.name || hit.id}`
        }
        return name
      }
    }
  }
  return sel.model + (sel.reasoningEffort ? ` · ${sel.reasoningEffort}` : '')
}

function updateModelUi() {
  const btn = $('detail-model')
  if (!btn) return
  if (!detail || detail.source !== 'dsh') {
    btn.hidden = true
    return
  }
  btn.hidden = false
  const models = detail.models
  if (!models) {
    btn.textContent = '模型：读取中…'
    btn.disabled = true
    return
  }
  btn.disabled = false
  btn.textContent = `模型：${modelDisplayName(models.current)}${models.bridgeAvailable === false ? '（桥未运行）' : ''}`
}

async function loadDetailModels() {
  if (!detail || detail.source !== 'dsh') return
  const current = detail
  try {
    const result = await api.fetchModels('dsh', current.sessionId)
    if (detail !== current) return
    detail.models = result
    updateModelUi()
  } catch (error) {
    if (detail !== current) return
    detail.models = { ok: false, error: error && error.message ? error.message : String(error), current: null, groups: [] }
    updateModelUi()
  }
}

async function selectDetailModel(provider, model, reasoningEffort) {
  if (!detail) return
  const current = detail
  try {
    const result = await api.selectModel('dsh', current.sessionId, provider, model, reasoningEffort)
    if (detail !== current) return
    if (!result || result.ok !== true) {
      setDetailBanner(`切换模型失败：${(result && (result.error || result.code)) || '未知错误'}`)
      return
    }
    if (!detail.models) detail.models = { ok: true, bridgeAvailable: true, current: null, groups: [] }
    detail.models.current = result.selected || { provider, model, reasoningEffort: reasoningEffort || '' }
    updateModelUi()
    setDetailBanner('')
    setTimeout(loadDetailHistory, 300)
  } catch (error) {
    if (detail === current) setDetailBanner(`切换模型失败：${error && error.message ? error.message : error}`)
  }
}

function openDetailModelPicker() {
  if (!detail || detail.source !== 'dsh') return
  const models = detail.models
  if (!models || !models.ok) {
    window.alert((models && models.error) || '模型目录尚未读取完成，请稍后再试')
    return
  }
  if (!models.bridgeAvailable || !Array.isArray(models.groups) || models.groups.length === 0) {
    window.alert(`当前模型：${modelDisplayName(models.current)}\n\n${models.error || '需要在电脑端更新并重启 DSH 本地发送桥插件（bridge/dsh-plugin）后才能切换模型。'}`)
    return
  }
  const choices = []
  for (const g of models.groups) for (const m of g.models || []) choices.push({ group: g, model: m })
  if (!choices.length) {
    window.alert('没有可用模型')
    return
  }
  const dialog = document.createElement('dialog')
  dialog.className = 'settings'
  dialog.style.width = 'min(460px, 92vw)'
  const body = el('div', 'settings-body')
  const title = el('h3', 'settings-head', '选择模型（与 DSH WebUI 同一会话）')
  title.style.margin = '0 0 10px'
  body.appendChild(title)
  const modelSelect = document.createElement('select')
  modelSelect.style.width = '100%'
  modelSelect.style.padding = '8px'
  choices.forEach((c) => {
    const opt = document.createElement('option')
    opt.value = `${c.group.id}\u0000${c.model.id}`
    opt.textContent = `${c.group.name || c.group.id} / ${c.model.name || c.model.id}`
    modelSelect.appendChild(opt)
  })
  body.appendChild(modelSelect)
  const effortLabel = el('div', '', '思考强度')
  effortLabel.style.marginTop = '12px'
  body.appendChild(effortLabel)
  const effortSelect = document.createElement('select')
  effortSelect.style.width = '100%'
  effortSelect.style.padding = '8px'
  effortSelect.style.marginTop = '6px'
  body.appendChild(effortSelect)
  const fillEfforts = () => {
    effortSelect.replaceChildren()
    const hit = choices.find((c) => `${c.group.id}\u0000${c.model.id}` === modelSelect.value)
    if (!hit) return
    const efforts = hit.model.reasoning && Array.isArray(hit.model.reasoning.efforts) ? hit.model.reasoning.efforts : []
    const def = document.createElement('option')
    def.value = ''
    def.textContent = hit.model.reasoning && hit.model.reasoning.defaultEffort
      ? `默认强度（${hit.model.reasoning.defaultEffort}）` : '默认强度（自动）'
    effortSelect.appendChild(def)
    for (const e of efforts) {
      const opt = document.createElement('option')
      opt.value = e.id
      opt.textContent = e.name || e.id
      effortSelect.appendChild(opt)
    }
    const cur = models.current
    if (cur && cur.provider === hit.group.id && cur.model === hit.model.id && cur.reasoningEffort) {
      effortSelect.value = cur.reasoningEffort
    }
  }
  const cur = models.current
  if (cur) {
    const key = `${cur.provider}\u0000${cur.model}`
    if ([...modelSelect.options].some((o) => o.value === key)) modelSelect.value = key
  }
  modelSelect.addEventListener('change', fillEfforts)
  fillEfforts()
  const actions = el('div', 'setting-actions')
  actions.style.marginTop = '14px'
  actions.style.display = 'flex'
  actions.style.justifyContent = 'flex-end'
  actions.style.gap = '8px'
  const cancel = el('button', 'btn small ghost', '取消')
  cancel.type = 'button'
  cancel.addEventListener('click', () => dialog.close())
  const apply = el('button', 'btn small', '切换')
  apply.type = 'button'
  apply.addEventListener('click', () => {
    const hit = choices.find((c) => `${c.group.id}\u0000${c.model.id}` === modelSelect.value)
    if (!hit) return
    dialog.close()
    selectDetailModel(hit.group.id, hit.model.id, effortSelect.value || '')
  })
  actions.append(cancel, apply)
  body.appendChild(actions)
  dialog.appendChild(body)
  dialog.addEventListener('close', () => dialog.remove())
  document.body.appendChild(dialog)
  dialog.showModal()
}

function mergeMessages(current, list) {
  for (const m of list) {
    if (!m) continue
    const key = stableKey(m)
    const prev = current.messages.get(key)
    const next = prev ? { ...prev, ...m, pending: false } : { ...m, pending: false }
    current.messages.set(key, next)
    const seq = Number(m.seq) || 0
    if (seq > 0 && seq < Number.MAX_SAFE_INTEGER / 2 && seq > (current.maxSeq || 0)) current.maxSeq = seq
  }
}

function minSeqOf(list) {
  let min = 0
  for (const m of list) {
    const seq = Number(m.seq) || 0
    if (seq > 0 && seq < Number.MAX_SAFE_INTEGER / 2 && (min === 0 || seq < min)) min = seq
  }
  return min
}

function reconcileEchoes(current) {
  if (!current.localEchoes.length) return
  const rpcIds = new Set()
  const msgIds = new Set()
  for (const m of current.messages.values()) {
    if (m.rpcId) rpcIds.add(m.rpcId)
    if (m.msgId) msgIds.add(m.msgId)
  }
  for (const p of current.pending) {
    if (p.rpcId) rpcIds.add(p.rpcId)
    if (p.msgId) msgIds.add(p.msgId)
  }
  current.localEchoes = current.localEchoes.filter((e) => !rpcIds.has(e.requestId) && !msgIds.has(e.requestId))
}

function mergedDetailMessages() {
  const durable = [...detail.messages.values()].sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0) || (a.at || 0) - (b.at || 0))
  const out = [...durable]
  const msgIds = new Set()
  const rpcIds = new Set()
  for (const m of durable) {
    if (m.msgId) msgIds.add(m.msgId)
    if (m.rpcId) rpcIds.add(m.rpcId)
  }
  for (const p of detail.pending) {
    if ((p.msgId && msgIds.has(p.msgId)) || (p.rpcId && rpcIds.has(p.rpcId))) continue
    out.push({ ...p, pending: true })
  }
  for (const e of detail.localEchoes) {
    if (rpcIds.has(e.requestId) || msgIds.has(e.requestId)) continue
    out.push({
      role: 'user',
      text: e.text,
      at: e.at,
      seq: Number.MAX_SAFE_INTEGER,
      id: `local:${e.requestId}`,
      pending: true,
      local: true,
      echoState: e.state,
      echoError: e.error || '',
      requestId: e.requestId,
    })
  }
  return out
}

function scrollMetrics() {
  const scroll = $('detail-scroll')
  return { top: scroll.scrollTop, height: scroll.scrollHeight, client: scroll.clientHeight }
}

function atBottom(metrics) {
  return metrics.height - metrics.top - metrics.client < 180
}

async function loadDetailHistory() {
  if (!detail || detail.loading) return
  const current = detail
  current.loading = true
  const metricsBefore = scrollMetrics()
  const wasAtBottom = atBottom(metricsBefore)
  const prevMaxSeq = current.initialized ? current.maxSeq : 0
  const prevKeys = current.initialized ? new Set(current.messages.keys()) : new Set()
  try {
    const result = await api.fetchHistory(current.source, current.sessionId, 60, 0)
    if (detail !== current) return
    if (!result.ok) {
      current.banner = `历史对话读取失败：${result.error || '未知错误'}`
      $('detail-banner').hidden = false
      $('detail-banner').textContent = current.banner
      return
    }
    if (result.title) current.title = result.title
    if (result.workspace) current.workspace = result.workspace
    const latest = result.messages || []
    let pageOldest = minSeqOf(latest)
    mergeMessages(current, latest)
    if (result.truncated) current.truncated = true
    if (!result.hasMore) current.reachedStart = true
    // 补缺口：上一轮已加载到 prevMaxSeq，新页最老一条若比它新，说明中间有新消息把旧消息挤出最新一页。
    // 循环向前取，直到新页与已加载范围重叠或到达历史起点。
    let bridged = !(prevMaxSeq > 0 && pageOldest > 0 && prevMaxSeq < pageOldest)
    let hasMore = Boolean(result.hasMore)
    let guard = 0
    while (!bridged && hasMore && guard < 10) {
      const page = await api.fetchHistory(current.source, current.sessionId, 60, pageOldest)
      if (detail !== current) return
      if (!page.ok) break
      const msgs = page.messages || []
      const oldest = minSeqOf(msgs)
      mergeMessages(current, msgs)
      if (page.truncated) current.truncated = true
      if (!page.hasMore) {
        current.reachedStart = true
        hasMore = false
      }
      if (!oldest || oldest >= pageOldest) break
      pageOldest = oldest
      bridged = pageOldest <= prevMaxSeq
      guard++
    }
    current.pending = result.pending || []
    current.progress = result.progress || null
    reconcileEchoes(current)
    if (current.initialized && !wasAtBottom) {
      let fresh = 0
      for (const m of current.messages.values()) {
        if (!prevKeys.has(stableKey(m)) && (Number(m.seq) || 0) > prevMaxSeq) fresh++
      }
      if (fresh > 0) current.newHint += fresh
    }
    current.initialized = true
    current.banner = ''
    $('detail-banner').hidden = true
    updateDetailHeader()
    updateProgressUi()
    renderDetail(wasAtBottom ? 'bottom' : 'keep')
  } catch (error) {
    if (detail === current) {
      current.banner = `历史对话读取失败：${error && error.message ? error.message : error}`
      $('detail-banner').hidden = false
      $('detail-banner').textContent = current.banner
    }
  } finally {
    current.loading = false
  }
}

async function loadDetailOlder() {
  if (!detail || detail.loadingOlder) return
  const current = detail
  let oldestSeq = 0
  for (const m of current.messages.values()) {
    const seq = Number(m.seq) || 0
    if (seq > 0 && seq < Number.MAX_SAFE_INTEGER / 2 && (oldestSeq === 0 || seq < oldestSeq)) oldestSeq = seq
  }
  if (oldestSeq <= 0 || current.reachedStart) return
  current.loadingOlder = true
  detailSignature = ''
  const before = scrollMetrics()
  renderDetail('keep')
  try {
    const result = await api.fetchHistory(current.source, current.sessionId, 60, oldestSeq)
    if (detail !== current) return
    if (result.ok) {
      mergeMessages(current, result.messages || [])
      if (!result.hasMore) current.reachedStart = true
      if (result.truncated) current.truncated = true
      updateProgressUi()
      renderDetail('preserve', before)
    } else {
      $('detail-banner').hidden = false
      $('detail-banner').textContent = `加载更早消息失败：${result.error || '未知错误'}`
    }
  } catch (error) {
    $('detail-banner').hidden = false
    $('detail-banner').textContent = `加载更早消息失败：${error && error.message ? error.message : error}`
  } finally {
    current.loadingOlder = false
    if (detail === current) {
      detailSignature = ''
      renderDetail('keep')
    }
  }
}

function renderDetail(mode, beforeMetrics) {
  if (!detail) return
  const scroll = $('detail-scroll')
  const metricsBefore = beforeMetrics || scrollMetrics()
  const messages = mergedDetailMessages()
  const moreOlder = !detail.reachedStart && detail.messages.size > 0
  let sig = `${moreOlder}|${detail.loadingOlder}|${detail.truncated}|${detail.source}|${detail.sessionId}|${detail.banner}|`
  for (const m of messages) sig += `${m.id || m.seq}|${m.role}|${m.pending ? 'P' : 'D'}|${m.echoState || ''}|${m.echoError || ''}|${JSON.stringify(m.files || [])}|${JSON.stringify(m.images || [])}|${m.text}\n`
  if (sig === detailSignature) {
    if (mode === 'bottom') scroll.scrollTop = scroll.scrollHeight
    else if (mode === 'preserve') scroll.scrollTop = metricsBefore.top + (scroll.scrollHeight - metricsBefore.height)
    updateNewHint()
    return
  }
  detailSignature = sig

  const container = $('detail-messages')
  container.replaceChildren()

  if (detail.truncated) container.appendChild(el('div', 'history-note', '仅显示近期历史'))
  if (moreOlder) {
    const btn = el('button', 'btn small older-btn', detail.loadingOlder ? '加载中…' : '加载更早消息')
    btn.type = 'button'
    btn.disabled = detail.loadingOlder
    btn.addEventListener('click', loadDetailOlder)
    container.appendChild(btn)
  }
  if (messages.length === 0) {
    container.appendChild(emptyState(['还没有可显示的文字对话。']))
  } else {
    for (const m of messages) container.appendChild(buildMessageNode(m))
  }
  if (mode === 'bottom') scroll.scrollTop = scroll.scrollHeight
  else if (mode === 'preserve') scroll.scrollTop = metricsBefore.top + (scroll.scrollHeight - metricsBefore.height)
  else scroll.scrollTop = metricsBefore.top
  updateNewHint()
}

function updateNewHint() {
  const hint = $('detail-new-hint')
  if (!hint) return
  hint.hidden = !detail || detail.newHint <= 0
  if (!hint.hidden) hint.textContent = `有 ${detail.newHint} 条新消息 · 查看最新`
}

function echoLabel(state) {
  switch (state) {
    case 'sending': return '我 · 发送中…'
    case 'queued': return '我 · 已排队'
    case 'accepted': return '我 · 送达待确认'
    case 'delivered': return '我 · 已写入会话'
    case 'unknown': return '我 · 投递结果未知（未重发）'
    case 'failed': return '我 · 未发送'
    default: return '我 · 发送中…'
  }
}

function formatFileSize(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  let v = n / 1024
  if (v < 1024) return `${v.toFixed(1)} KB`
  v /= 1024
  if (v < 1024) return `${v.toFixed(1)} MB`
  return `${(v / 1024).toFixed(2)} GB`
}

function formatDownloadSpeed(bytesPerSec) {
  const n = Number(bytesPerSec) || 0
  if (n < 1024) return `${n.toFixed(0)} B/s`
  const kb = n / 1024
  if (kb < 1024) return `${kb.toFixed(1)} KB/s`
  return `${(kb / 1024).toFixed(2)} MB/s`
}

function showDesktopDownload(text, cancellable) {
  const box = $('detail-download')
  if (!box) return
  box.hidden = false
  $('detail-download-label').textContent = text
  $('detail-download-cancel').hidden = !cancellable
}

function cancelDesktopDownload() {
  if (desktopDownload && desktopDownload.controller) {
    try { desktopDownload.controller.abort() } catch { /* ignore */ }
  }
  desktopDownload = null
  const box = $('detail-download')
  if (box) box.hidden = true
}

async function downloadDetailFile(ref) {
  if (!detail) return
  if (desktopDownload) {
    window.alert('当前有下载任务进行中，请等待完成或先取消')
    return
  }
  const source = detail.source
  const sessionId = detail.sessionId
  const params = new URLSearchParams({ source, sessionId })
  if (ref && ref.attachmentId) params.set('attachmentId', ref.attachmentId)
  else if (ref && ref.path) params.set('path', ref.path)
  else return
  showDesktopDownload('正在校验文件大小与下载许可…', false)
  let info
  try {
    info = await api.fileInfo(source, sessionId, ref)
  } catch (error) {
    $('detail-download').hidden = true
    window.alert(`无法校验下载：${error && error.message ? error.message : error}`)
    return
  }
  if (!info || !info.ok) {
    $('detail-download').hidden = true
    window.alert(`无法校验下载：${(info && info.error) || '电脑端没有返回校验结果'}`)
    return
  }
  if (!info.allowed) {
    $('detail-download').hidden = true
    const reason = info.error || '该文件不在本会话对话中'
    window.alert(`不允许下载\n\n文件：${info.name || (ref && ref.name) || '未知'}\n状态：未通过本会话白名单校验\n原因：${reason}${info.code ? `\n校验码：${info.code}` : ''}\n\n只有本会话对话中真实引用过的附件或文件才允许下载。`)
    return
  }
  const name = info.name || (ref && ref.name) || 'download'
  const total = Math.max(0, Number(info.bytes) || 0)
  const check = info.check || '已通过本会话白名单校验'
  const confirmed = window.confirm(`确认下载\n\n文件名：${name}\n大小：${formatFileSize(total)}\n下载前校验：允许下载（${check}）${info.kind === 'image' ? '\n类型：图片' : ''}\n\n点击「确定」开始下载。`)
  if (!confirmed) {
    $('detail-download').hidden = true
    return
  }
  const controller = new AbortController()
  const state = { controller, name }
  desktopDownload = state
  showDesktopDownload(`已开始下载：${name}`, true)
  const startedAt = performance.now()
  let lastAt = startedAt
  let lastBytes = 0
  let speed = 0
  let received = 0
  try {
    const res = await fetch(`/api/mobile/file?${params.toString()}`, { signal: controller.signal })
    if (!res.ok) {
      let message = `HTTP ${res.status}`
      try {
        const body = await res.json()
        if (body && body.error) message = body.error
      } catch { /* ignore */ }
      throw new Error(message)
    }
    const totalBytes = Number(res.headers.get('content-length')) || total
    const reader = res.body.getReader()
    const chunks = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || !value.length) continue
      chunks.push(value)
      received += value.length
      const now = performance.now()
      const dt = now - lastAt
      if (dt >= 200) {
        const delta = received - lastBytes
        if (delta > 0) {
          const inst = delta * 1000 / dt
          speed = speed <= 0 ? inst : (speed * 0.55 + inst * 0.45)
        }
        lastAt = now
        lastBytes = received
        const pct = totalBytes > 0 ? Math.min(100, Math.round(received * 100 / totalBytes)) : -1
        showDesktopDownload(`下载中${pct >= 0 ? ` ${pct}%` : ''} · ${formatFileSize(received)}${totalBytes > 0 ? ` / ${formatFileSize(totalBytes)}` : ''} · ${speed > 0 ? formatDownloadSpeed(speed) : '速度计算中…'}`, true)
      }
    }
    const blob = new Blob(chunks, { type: res.headers.get('content-type') || 'application/octet-stream' })
    const objectUrl = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = objectUrl
    a.download = name
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    setTimeout(() => {
      a.remove()
      URL.revokeObjectURL(objectUrl)
    }, 5000)
    const elapsed = Math.max(1, performance.now() - startedAt)
    const avg = received > 0 ? received * 1000 / elapsed : 0
    showDesktopDownload(`下载完成：${name} · ${formatFileSize(received)} · 用时 ${(elapsed / 1000).toFixed(1)} 秒${avg > 0 ? ` · 平均 ${formatDownloadSpeed(avg)}` : ''}`, false)
    setTimeout(() => {
      if (!desktopDownload) $('detail-download').hidden = true
    }, 7000)
  } catch (error) {
    if (error && error.name === 'AbortError') {
      showDesktopDownload(`已取消下载：${name}`, false)
      setTimeout(() => {
        if (!desktopDownload) $('detail-download').hidden = true
      }, 3000)
    } else {
      $('detail-download').hidden = true
      window.alert(`下载失败：${error && error.message ? error.message : error}`)
    }
  } finally {
    if (desktopDownload === state) desktopDownload = null
  }
}

function buildMessageNode(m) {
  const mine = m.role === 'user'
  const wrap = el('div', `msg-row ${mine ? 'mine' : 'theirs'}`)
  const who = el('div', 'msg-who')
  let label
  if (mine) {
    if (m.local) label = echoLabel(m.echoState)
    else if (m.pending) label = '我 · 已排队待处理'
    else label = '我'
  } else label = '助手'
  if (m.at > 0 && !m.pending) {
    const d = new Date(m.at)
    label += ` · ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  who.textContent = label
  wrap.appendChild(who)
  const bubble = el('div', `msg-bubble ${mine ? 'user' : 'assistant'}`)
  if (m.text) bubble.appendChild(renderMarkdown(m.text))
  wrap.appendChild(bubble)
  for (const img of m.images || []) {
    const dims = img.width > 0 && img.height > 0 ? ` · ${img.width}×${img.height}` : ''
    const btn = el('button', 'btn small ghost', `🖼 ${img.name || '图片'}${img.bytes ? ` · ${formatFileSize(img.bytes)}` : ''}${dims} · 点击下载`)
    btn.type = 'button'
    btn.style.marginTop = '4px'
    btn.addEventListener('click', () => downloadDetailFile({ attachmentId: img.attachmentId, name: img.name }))
    wrap.appendChild(btn)
  }
  for (const f of m.files || []) {
    const btn = el('button', 'btn small ghost', `📎 ${f.name || '附件'}${f.bytes ? ` · ${formatFileSize(f.bytes)}` : ''} · 点击下载`)
    btn.type = 'button'
    btn.style.marginTop = '4px'
    btn.addEventListener('click', () => downloadDetailFile({ attachmentId: f.attachmentId, name: f.name }))
    wrap.appendChild(btn)
  }
  const failed = m.local && (m.echoState === 'failed' || m.echoState === 'unknown')
  if (failed) {
    const state = el('div', `msg-state ${m.echoState === 'unknown' ? 'warn-text' : 'bad-text'}`)
    state.textContent = m.echoError || (m.echoState === 'unknown' ? '投递结果未知，未自动重发' : '未发送')
    wrap.appendChild(state)
    if (m.echoState === 'failed') {
      const retry = el('button', 'btn small retry-btn', '重试')
      retry.type = 'button'
      retry.addEventListener('click', () => {
        if (!detail) return
        detail.localEchoes = detail.localEchoes.filter((e) => e.requestId !== m.requestId)
        detailSignature = ''
        renderDetail('keep')
        sendDetailMessage(m.text)
      })
      wrap.appendChild(retry)
    }
  }
  return wrap
}

function updateProgressUi() {
  if (!detail) return
  const box = $('detail-progress')
  const p = detail.progress
  if (!p) {
    box.hidden = true
    return
  }
  box.hidden = false
  const label = p.label || (p.running ? '运行中…' : '空闲')
  const labelEl = $('detail-progress-label')
  labelEl.textContent = `${p.running ? '● ' : '○ '}${label}`
  labelEl.classList.toggle('running', Boolean(p.running))
  const now = Date.now()
  const parts = []
  if (p.running) {
    const since = p.runningSince || p.turnStartedAt
    if (since) parts.push(`已运行 ${formatClock(Math.max(0, now - since))}`)
    if (p.step) parts.push(`第 ${p.step} 步`)
    if (p.toolCalls) parts.push(`工具 ${p.toolCalls} 次`)
    if (p.lastEventAt && now - p.lastEventAt > 5 * 60 * 1000) parts.push('暂无更新')
  } else if (p.lastEndReason) {
    parts.push(`上次：${kindLabel(p.lastEndReason).replace('会话', '')}`)
  }
  if (p.lastEventAt) parts.push(`最后活动 ${formatRelative(p.lastEventAt, now)}`)
  let meta = parts.join(' · ')
  if (p.detail) meta += `\n${p.detail}`
  $('detail-progress-meta').textContent = meta
}

function newRequestId() {
  try {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID()
  } catch {
    /* fallback */
  }
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function setDetailBanner(text) {
  const node = $('detail-banner')
  node.hidden = !text
  node.textContent = text || ''
}

async function sendDetailMessage(textOverride) {
  if (!detail) return
  const current = detail
  if (current.sending) return
  if (isStale()) {
    setDetailBanner('数据已过期，已暂停发送。请先点右上角重新连接或等待扫描恢复。')
    return
  }
  const input = $('detail-input')
  const fromInput = typeof textOverride !== 'string'
  const text = String(fromInput ? input.value : textOverride).trim()
  if (!text) return
  current.sending = true
  const btn = $('detail-send')
  btn.disabled = true
  btn.textContent = '发送中…'
  const requestId = newRequestId()
  const echo = { requestId, text, at: Date.now(), state: 'sending', error: '' }
  current.localEchoes.push(echo)
  if (fromInput) input.value = ''
  detailSignature = ''
  const wasAtBottom = atBottom(scrollMetrics())
  renderDetail(wasAtBottom ? 'bottom' : 'keep')
  try {
    const result = await api.sendMessage(current.source, current.sessionId, text, requestId)
    if (detail !== current) return
    if (result && result.ok) {
      echo.state = result.state || 'queued'
      echo.messageId = result.messageId || null
      echo.error = ''
      setDetailBanner('')
      setTimeout(loadDetailHistory, 300)
    } else {
      const code = result && result.code
      const unknown = !result || code === 'BRIDGE_TIMEOUT' || code === 'UNKNOWN_DELIVERY' || (result && result.state === 'unknown')
      echo.state = unknown ? 'unknown' : 'failed'
      echo.error = (result && result.error) || '发送失败'
      setDetailBanner(unknown
        ? `投递结果未知：${echo.error}（不会自动重发；可稍后看历史或手动重试）`
        : `发送失败：${echo.error}`)
    }
  } catch (error) {
    if (detail === current) {
      echo.state = 'unknown'
      echo.error = error && error.message ? error.message : String(error)
      setDetailBanner(`投递结果未知：${echo.error}（不会自动重发）`)
    }
  } finally {
    current.sending = false
    if (detail === current) {
      updateComposerState()
      detailSignature = ''
      renderDetail(atBottom(scrollMetrics()) ? 'bottom' : 'keep')
    }
  }
}

function tick() {
  const now = Date.now()
  for (const node of document.querySelectorAll('[data-since]')) {
    node.textContent = formatClock(Math.max(0, now - Number(node.dataset.since)))
  }
  for (const node of document.querySelectorAll('[data-activity]')) {
    node.textContent = `最后活动 ${formatRelative(Number(node.dataset.activity), now)}`
  }
  for (const node of document.querySelectorAll('[data-timestamp]')) {
    const value = formatRelative(Number(node.dataset.timestamp), now)
    if (node.textContent !== value) node.textContent = value
  }
  updateSyncUi()
  if (detail) updateProgressUi()
}

/* ---------------- 通知（浏览器 Notification API） ---------------- */

function completionKey(item) {
  return `${item.source || 'dsh'}|${item.sessionId}|${item.endedAt}|${item.reason}`
}

function notifySupported() {
  return typeof window.Notification !== 'undefined'
}

function notificationPermission() {
  return notifySupported() ? Notification.permission : 'unsupported'
}

function renderNotifyStatus() {
  const node = $('notify-status')
  if (!node) return
  const permission = notificationPermission()
  node.textContent = permission === 'granted'
    ? '已允许：会话结束时弹系统通知'
    : permission === 'denied'
      ? '已被浏览器拒绝：请在系统通知设置里允许本应用'
      : permission === 'unsupported'
        ? '当前浏览器不支持系统通知'
        : '尚未授权：点右侧按钮允许系统通知'
}

function showNotice(title, body, options) {
  if (notificationPermission() !== 'granted') return false
  try {
    const onClick = options && typeof options.onClick === 'function' ? options.onClick : null
    const note = new Notification(title, { body, icon: '/icon.png', requireInteraction: true, ...(options || {}) })
    note.onclick = () => {
      try { if (onClick) onClick() } catch { /* ignore */ }
      window.focus()
      note.close()
    }
    return true
  } catch {
    return false
  }
}

function handleCompletions(completed) {
  if (!completionBaselineReady) {
    for (const item of completed) seenCompletions.add(completionKey(item))
    completionBaselineReady = true
    return
  }
  for (const item of completed) {
    const key = completionKey(item)
    if (seenCompletions.has(key)) continue
    seenCompletions.add(key)
    const meta = [sourceLabel(item.source), item.workspace, item.durationMs ? `用时 ${formatDuration(item.durationMs)}` : '']
      .filter(Boolean).join(' · ')
    showNotice(`${kindLabel(item.reason)} · ${item.title}`, meta || item.title, {
      tag: `dsm-${key}`,
      onClick: () => openDetail(item),
    })
  }
}

async function authorizeAndTestNotify() {
  if (!notifySupported()) {
    window.alert('当前浏览器不支持系统通知')
    return
  }
  let permission = Notification.permission
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission()
    } catch {
      permission = Notification.permission
    }
  }
  renderNotifyStatus()
  if (permission === 'granted') {
    showNotice('会话监视器', '测试通知：会话完成时会像这样提醒你。', { tag: 'dsm-test' })
  } else {
    window.alert('通知未获授权。请在浏览器/系统通知设置里允许本应用后重试。')
  }
}

/* ---------------- 设置与启动 ---------------- */

function setSettingsOpen(open) {
  settingsOpen = open
  const dialog = $('settings')
  if (open && !dialog.open) dialog.showModal()
  if (!open && dialog.open) dialog.close()
  $('btn-settings').setAttribute('aria-expanded', open ? 'true' : 'false')
  if (open) refreshDevices()
}

async function chooseRoot() {
  const result = await api.chooseRoot()
  if (result && result.error) window.alert(result.error)
}

const ROLE_NAMES = { watch: '监视（只看状态）', read: '可阅读（+历史对话）', send: '可发送（+发消息）' }

async function refreshDevices() {
  const box = $('device-list')
  if (!box) return
  let devices = []
  try {
    const result = await api.getDevices()
    devices = Array.isArray(result.devices) ? result.devices : []
  } catch {
    devices = []
  }
  box.replaceChildren()
  if (devices.length === 0) {
    box.appendChild(el('div', 'device-empty', '还没有已配对设备。生成配对码，在手机「连接电脑」里输入地址与配对码。'))
    return
  }
  for (const device of devices) {
    const row = el('div', `device-row${device.revokedAt ? ' revoked' : ''}`)
    const info = el('div', 'device-info')
    info.appendChild(el('div', 'device-name', device.name || '未命名设备'))
    const meta = [device.platform || 'Android', device.id]
    if (device.lastSeenAt) meta.push(`最近 ${formatRelative(device.lastSeenAt, Date.now())}`)
    if (device.revokedAt) meta.push('已撤销')
    info.appendChild(el('div', 'device-meta', meta.join(' · ')))
    row.appendChild(info)
    if (!device.revokedAt) {
      const select = el('select', 'device-role')
      select.setAttribute('aria-label', `${device.name} 的权限`)
      for (const role of ['watch', 'read', 'send']) {
        const option = el('option', '', ROLE_NAMES[role])
        option.value = role
        if (device.role === role) option.selected = true
        select.appendChild(option)
      }
      select.addEventListener('change', async () => {
        try {
          const result = await api.setDeviceRole(device.id, select.value)
          if (result && result.error) window.alert(`修改权限失败：${result.error}`)
        } catch (error) {
          window.alert(`修改权限失败：${error && error.message ? error.message : error}`)
        }
        refreshDevices()
      })
      row.appendChild(select)
      const revoke = el('button', 'btn small ghost', '撤销')
      revoke.type = 'button'
      revoke.addEventListener('click', async () => {
        if (!window.confirm(`撤销「${device.name}」的配对？撤销后这台手机将立即失去访问权限。`)) return
        try {
          const result = await api.revokeDevice(device.id)
          if (result && result.error) window.alert(`撤销失败：${result.error}`)
        } catch (error) {
          window.alert(`撤销失败：${error && error.message ? error.message : error}`)
        }
        refreshDevices()
      })
      row.appendChild(revoke)
    }
    box.appendChild(row)
  }
}

function updatePairCodeUi() {
  const node = $('pairing-code-info')
  if (!node) return
  if (!pairCodeInfo) {
    node.textContent = '2 分钟内有效，仅可使用一次'
    return
  }
  const left = Math.max(0, Math.ceil((pairCodeInfo.expiresAt - Date.now()) / 1000))
  if (left <= 0) {
    node.textContent = '配对码已过期，请重新生成'
    clearInterval(pairCodeTimer)
    pairCodeTimer = null
    return
  }
  node.textContent = `配对码 ${pairCodeInfo.code} · 剩余 ${Math.floor(left / 60)}:${pad2(left % 60)}（手机端「连接电脑」输入）`
}

async function issuePairCode() {
  try {
    const result = await api.issuePairingCode()
    if (!result || result.error) throw new Error((result && result.error) || '生成失败')
    pairCodeInfo = { code: result.code, expiresAt: result.expiresAt }
    if (result.urls && result.urls.length) $('pairing-info').textContent = result.urls.join('\n')
    if (pairCodeTimer) clearInterval(pairCodeTimer)
    pairCodeTimer = setInterval(updatePairCodeUi, 1000)
    updatePairCodeUi()
    refreshDevices()
  } catch (error) {
    $('pairing-code-info').textContent = `生成失败：${error && error.message ? error.message : error}`
  }
}

function wireUi() {
  $('settings').addEventListener('close', () => {
    settingsOpen = false
    $('btn-settings').setAttribute('aria-expanded', 'false')
  })
  for (const source of ['dsh', 'codex']) {
    const tab = $('tab-' + source)
    tab.addEventListener('click', () => {
      if (activeSource === source) return
      activeSource = source
      try { window.localStorage.setItem('dsm.source', source) } catch { /* ignore */ }
      resetList()
    })
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      const next = event.key === 'Home' ? 'dsh' : event.key === 'End' ? 'codex' : source === 'dsh' ? 'codex' : 'dsh'
      $('tab-' + next).click()
      $('tab-' + next).focus()
    })
  }
  $('btn-detail-back').addEventListener('click', closeDetail)
  $('detail-send').addEventListener('click', () => sendDetailMessage())
  $('detail-model').addEventListener('click', openDetailModelPicker)
  $('detail-download-cancel').addEventListener('click', cancelDesktopDownload)
  $('detail-input').addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      sendDetailMessage()
    }
  })
  $('detail-new-hint').addEventListener('click', () => {
    if (!detail) return
    detail.newHint = 0
    updateNewHint()
    renderDetail('bottom')
  })
  $('btn-settings').addEventListener('click', () => setSettingsOpen(!settingsOpen))
  $('btn-settings-close').addEventListener('click', () => setSettingsOpen(false))
  $('btn-choose-root').addEventListener('click', chooseRoot)
  $('btn-banner-choose').addEventListener('click', chooseRoot)
  $('btn-open-root').addEventListener('click', () => api.openRoot())
  $('btn-test-notify').addEventListener('click', authorizeAndTestNotify)
  $('btn-pair-code').addEventListener('click', issuePairCode)
  $('btn-reconnect').addEventListener('click', () => window.location.reload())
  $('chk-login').addEventListener('change', async (event) => {
    const enabled = event.target.checked
    const actual = await api.setOpenAtLogin(enabled)
    event.target.checked = Boolean(actual)
  })
  $('search-input').addEventListener('input', (event) => {
    searchQuery = String(event.target.value || '').trim().toLowerCase()
    resetList()
  })
  $('chk-abnormal').addEventListener('change', (event) => {
    onlyAbnormal = Boolean(event.target.checked)
    resetList()
  })
}

async function refreshBalance() {
  const label = $('balance-text')
  const pill = $('balance-pill')
  if (!label) return
  try {
    const b = await jsonFetch('/api/balance')
    if (b && b.available) {
      label.textContent = `余额 ${b.amount}`
      if (pill) pill.title = b.line || 'DeepSeek 余额'
    } else {
      label.textContent = '余额未读取'
      if (pill) pill.title = (b && b.line) || '电脑端需安装并加载 DSH 余额插件'
    }
  } catch {
    label.textContent = '余额不可用'
    if (pill) pill.title = '读取 DeepSeek 余额失败'
  }
}

async function boot() {
  wireUi()
  renderNotifyStatus()
  window.addEventListener('pointerdown', () => {
    if (notificationPermission() === 'default') {
      Notification.requestPermission().then(renderNotifyStatus).catch(() => {})
    }
  }, { once: true })
  eventsSource = api.onSnapshot(renderSnapshot)
  try {
    const snap = await api.getSnapshot()
    renderSnapshot(snap)
  } catch (error) {
    console.error('getSnapshot failed', error)
  }
  try {
    const prefs = await api.getPrefs()
    $('chk-login').checked = Boolean(prefs && prefs.openAtLogin)
    $('app-version').textContent = prefs && prefs.version ? `v${prefs.version}` : ''
    if (prefs && prefs.pairing) {
      const lines = []
      lines.push(prefs.pairing.urls.length ? prefs.pairing.urls.join('\n') : '（没有可用的局域网地址）')
      lines.push(`电脑名 ${prefs.pairing.serverName || '—'}`)
      $('pairing-info').textContent = lines.join('\n')
    }
  } catch {
    /* ignore */
  }
  refreshDevices()
  refreshBalance()
  setInterval(refreshBalance, 30000)
  setInterval(tick, 1000)
}

boot()
