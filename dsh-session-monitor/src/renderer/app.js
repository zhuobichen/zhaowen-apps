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
  sendMessage: async (source, sessionId, text) => {
    const res = await fetch('/api/mobile/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source, sessionId, text }),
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
let detailHistoryTimer = null
let detailTickTimer = null
let detailSignature = ''
let settingsOpen = false
const seenCompletions = new Set()
let completionBaselineReady = false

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
          if (/^https?:\/\//i.test(url)) {
            const a = el('a', 'md-link', label)
            a.href = url
            a.target = '_blank'
            a.rel = 'noreferrer noopener'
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

function checkIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 12 12')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M2.5 6.2l2.3 2.3 4.7-5')
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.8')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

function warnIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 12 12')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M6 2.6v4.2M6 9.2v.2')
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.8')
  path.setAttribute('stroke-linecap', 'round')
  svg.appendChild(path)
  return svg
}

function childrenSuffix(meta, item) {
  const n = Number(item.childrenCount) || 0
  if (n > 0) {
    const running = Number(item.runningChildren) || 0
    meta.appendChild(el('span', 'sep', '·'))
    meta.appendChild(el('span', '', `含 ${n} 个子代理${running > 0 ? `（${running} 个运行中）` : ''}`))
  }
}

function buildRunningRow(item) {
  const row = el('div', 'row running-row clickable')
  row.append(el('span', 'status-dot running'))
  const body = el('div', 'row-body')
  const title = el('div', 'row-title', item.title || '未命名会话')
  title.title = item.title || ''
  body.appendChild(title)
  const meta = el('div', 'row-meta')
  if (item.workspace) {
    const ws = el('span', 'workspace', item.workspace)
    ws.title = item.workspace
    meta.appendChild(ws)
    meta.appendChild(el('span', 'sep', '·'))
  }
  const activity = el('span', 'last-activity mono')
  activity.dataset.activity = String(item.lastActivityAt || Date.now())
  meta.appendChild(activity)
  childrenSuffix(meta, item)
  if (item.quietMs > 5 * 60 * 1000 || (item.lastActivityAt && Date.now() - item.lastActivityAt > 5 * 60 * 1000)) {
    const chip = el('span', 'chip warn', '较久无新动静')
    meta.appendChild(chip)
  }
  body.appendChild(meta)
  const side = el('span', 'row-side')
  side.dataset.since = String(item.runningSince || item.lastActivityAt || Date.now())
  row.append(body, side)
  row.addEventListener('click', () => openDetail(item))
  return row
}

function buildSessionRow(item, hideWorkspace = false) {
  const row = el('div', 'row done-row clickable')
  const status = item.status || 'idle'
  const chipInfo = REASON_CHIP[item.reason]
  if (status === 'completed') {
    const cls = item.reason === 'completed' || !chipInfo ? 'completed' : chipInfo.cls
    const icon = el('span', `status-check ${cls}`)
    icon.appendChild(cls === 'completed' ? checkIcon() : warnIcon())
    row.appendChild(icon)
  } else {
    const dot = el('span', 'status-dot idle-dot')
    row.appendChild(dot)
  }
  const body = el('div', 'row-body')
  const title = el('div', 'row-title', item.title || '未命名会话')
  title.title = item.title || ''
  body.appendChild(title)
  const meta = el('div', 'row-meta')
  if (!hideWorkspace && item.workspace) {
    const ws = el('span', 'workspace', item.workspace)
    ws.title = item.workspace
    meta.appendChild(ws)
  }
  const sep = () => {
    if (meta.childNodes.length > 0) meta.appendChild(el('span', 'sep', '·'))
  }
  if (status === 'completed' && item.endedAt) {
    sep()
    const relative = el('span', 'inline-mono mono')
    relative.dataset.endedAt = String(item.endedAt)
    meta.appendChild(relative)
    if (item.durationMs !== null && item.durationMs !== undefined) {
      sep()
      meta.appendChild(el('span', '', `用时 ${formatDuration(item.durationMs)}`))
    }
    if (chipInfo) meta.appendChild(el('span', `chip ${chipInfo.cls}`, chipInfo.text))
  } else if (item.lastActivityAt) {
    sep()
    const relative = el('span', 'mono')
    relative.dataset.activity = String(item.lastActivityAt)
    meta.appendChild(relative)
  }
  childrenSuffix(meta, item)
  body.appendChild(meta)
  row.appendChild(body)
  row.addEventListener('click', () => openDetail(item))
  return row
}

function emptyState(lines) {
  const box = el('div', 'empty')
  box.appendChild(el('span', 'empty-mark', '◦'))
  for (const line of lines) box.appendChild(el('div', '', line))
  return box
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

function renderSnapshot(next) {
  if (!next) return
  snapshot = next
  const runningAll = (next.running || [])
  const pill = $('state-pill')
  const pillText = $('state-pill-text')
  if (runningAll.length > 0) {
    pill.classList.remove('idle')
    pill.classList.add('active')
    pillText.textContent = `${runningAll.length} 个运行中`
  } else {
    pill.classList.remove('active')
    pill.classList.add('idle')
    pillText.textContent = '全部空闲'
  }

  const dshAll = sessionsFor('dsh')
  const codexAll = sessionsFor('codex')
  $('tab-dsh-count').textContent = String(dshAll.length)
  $('tab-codex-count').textContent = String(codexAll.length)
  $('tab-dsh').classList.toggle('active', activeSource === 'dsh')
  $('tab-codex').classList.toggle('active', activeSource === 'codex')
  $('tab-dsh').setAttribute('aria-selected', activeSource === 'dsh' ? 'true' : 'false')
  $('tab-codex').setAttribute('aria-selected', activeSource === 'codex' ? 'true' : 'false')

  const banner = $('banner')
  if (!next.sessionsRoot) {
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

  const list = sessionsFor(activeSource)
  // 最新的对话排前面
  const running = list.filter((s) => s.status === 'running').sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
  const others = list.filter((s) => s.status !== 'running').sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
  $('running-count').textContent = String(running.length)
  $('done-count').textContent = String(others.length)

  const sig = `${activeSource}|${collapsedWorkspaces.size}|` + list.map((s) => `${s.source}:${s.sessionId}:${s.status}:${s.lastActivityAt}:${s.endedAt || 0}:${s.reason || ''}:${s.title}:${s.workspace}:${s.childrenCount || 0}:${s.runningChildren || 0}:${s.runningSince || 0}`).join('\n')
  if (sig === listSignature) {
    handleCompletions(next.completed || [])
    tick()
    return
  }
  listSignature = sig

  const runningList = $('running-list')
  runningList.replaceChildren()
  if (running.length === 0) {
    runningList.appendChild(emptyState(['没有正在运行的会话。', '安静。完成时这里会弹一条通知。']))
  } else {
    for (const item of running) runningList.appendChild(buildRunningRow(item))
  }

  const doneList = $('done-list')
  doneList.replaceChildren()
  if (others.length === 0) {
    if (activeSource === 'codex') {
      doneList.appendChild(emptyState(['还没有检测到 Codex 会话。', 'Codex 产生会话后（~/.codex/sessions/*.jsonl）会自动出现在这里。']))
    } else {
      doneList.appendChild(emptyState(['暂无其它会话。']))
    }
  } else {
    // 按工作区分组（组内按最新活动倒序，工作区按组内最新时间倒序）
    const groups = new Map()
    for (const item of others) {
      const ws = item.workspace || '未分组'
      if (!groups.has(ws)) groups.set(ws, [])
      groups.get(ws).push(item)
    }
    const ordered = [...groups.entries()]
      .map(([ws, items]) => {
        items.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
        return { ws, items, newest: items.length ? (items[0].lastActivityAt || 0) : 0 }
      })
      .sort((a, b) => b.newest - a.newest)
    for (const group of ordered) {
      const key = `${activeSource}:${group.ws}`
      const collapsed = collapsedWorkspaces.has(key)
      const head = el('div', 'ws-head')
      head.appendChild(el('span', 'ws-caret', collapsed ? '▸' : '▾'))
      head.appendChild(el('span', 'ws-name', group.ws))
      head.appendChild(el('span', 'ws-count', String(group.items.length)))
      head.addEventListener('click', () => {
        if (collapsedWorkspaces.has(key)) collapsedWorkspaces.delete(key)
        else collapsedWorkspaces.add(key)
        listSignature = ''
        if (snapshot) renderSnapshot(snapshot)
      })
      doneList.appendChild(head)
      if (collapsed) continue
      const body = el('div', 'ws-body')
      for (const item of group.items.slice(0, 200)) body.appendChild(buildSessionRow(item, true))
      doneList.appendChild(body)
    }
  }

  handleCompletions(next.completed || [])
  tick()
}

/* ---------------- 详情视图 ---------------- */

function openDetail(item) {
  detail = {
    source: item.source || 'dsh',
    sessionId: item.sessionId,
    title: item.title || '未命名会话',
    workspace: item.workspace || '',
    latest: [],
    older: [],
    pending: [],
    progress: null,
    localEchoes: [],
    latestHasMore: false,
    olderLoaded: false,
    olderHasMore: false,
    loading: false,
    loadingOlder: false,
    sending: false,
    banner: '',
  }
  detailSignature = ''
  $('homeView').hidden = true
  $('detailView').hidden = false
  $('detailView').removeAttribute('hidden')
  $('detail-banner').hidden = true
  $('detail-input').value = ''
  updateDetailHeader()
  renderDetail(true)
  loadDetailHistory()
  clearInterval(detailHistoryTimer)
  clearInterval(detailTickTimer)
  detailHistoryTimer = setInterval(loadDetailHistory, 2000)
  detailTickTimer = setInterval(() => {
    if (detail) updateProgressUi()
  }, 1000)
}

function closeDetail() {
  clearInterval(detailHistoryTimer)
  clearInterval(detailTickTimer)
  detailHistoryTimer = null
  detailTickTimer = null
  detail = null
  $('detailView').hidden = true
  $('homeView').hidden = false
}

function updateDetailHeader() {
  if (!detail) return
  $('detail-title').textContent = detail.title || detail.sessionId
  const parts = [sourceLabel(detail.source)]
  if (detail.workspace) parts.push(detail.workspace)
  parts.push('每 2 秒刷新进展')
  $('detail-subtitle').textContent = parts.join(' · ')
}

function mergedDetailMessages() {
  const byId = new Map()
  for (const m of detail.older) byId.set(m.id || `${m.seq}|${m.role}|${m.at}`, m)
  for (const m of detail.latest) byId.set(m.id || `${m.seq}|${m.role}|${m.at}`, m)
  const durable = [...byId.values()]
  durable.sort((a, b) => (a.seq > 0 ? a.seq : a.at) - (b.seq > 0 ? b.seq : b.at))
  const userTexts = new Set()
  const durableMsgIds = new Set()
  for (const m of durable) {
    if (m.role === 'user') userTexts.add(String(m.text || '').trim())
    if (m.msgId) durableMsgIds.add(m.msgId)
  }
  const pendingOut = []
  for (const p of detail.pending) {
    if (p.msgId && durableMsgIds.has(p.msgId)) continue
    if (p.role === 'user') userTexts.add(String(p.text || '').trim())
    pendingOut.push({ ...p, pending: true })
  }
  for (const e of detail.localEchoes) {
    if (userTexts.has(e.text.trim())) continue
    pendingOut.push({
      role: 'user',
      text: e.text,
      at: e.at,
      seq: Number.MAX_SAFE_INTEGER,
      id: `local:${e.at}`,
      pending: true,
      local: true,
      accepted: e.accepted,
    })
  }
  return [...durable, ...pendingOut]
}

async function loadDetailHistory() {
  if (!detail || detail.loading) return
  detail.loading = true
  const current = detail
  try {
    const result = await api.fetchHistory(current.source, current.sessionId, 60, 0)
    if (detail !== current) return
    if (result.ok) {
      if (result.title) current.title = result.title
      if (result.workspace) current.workspace = result.workspace
      current.latest = result.messages || []
      current.latestHasMore = Boolean(result.hasMore)
      current.pending = result.pending || []
      current.progress = result.progress || null
      const userTexts = new Set()
      for (const m of [...current.latest, ...current.older, ...current.pending]) {
        if (m.role === 'user') userTexts.add(String(m.text || '').trim())
      }
      current.localEchoes = current.localEchoes.filter((e) => !userTexts.has(e.text.trim()))
      if (current.olderLoaded && current.latest.length) {
        const boundary = current.latest[0].seq > 0 ? current.latest[0].seq : Number.MAX_SAFE_INTEGER
        current.older = current.older.filter((m) => m.seq > 0 && m.seq < boundary)
      }
      current.banner = ''
      $('detail-banner').hidden = true
      updateDetailHeader()
      updateProgressUi()
      renderDetail(false)
    } else {
      current.banner = `历史对话读取失败：${result.error || '未知错误'}`
      $('detail-banner').hidden = false
      $('detail-banner').textContent = current.banner
    }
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
  const merged = mergedDetailMessages()
  let oldestSeq = 0
  for (const m of merged) {
    if (m.seq > 0 && m.seq < Number.MAX_SAFE_INTEGER / 2) {
      oldestSeq = m.seq
      break
    }
  }
  if (oldestSeq <= 0) return
  const current = detail
  current.loadingOlder = true
  detailSignature = ''
  renderDetail(false)
  try {
    const result = await api.fetchHistory(current.source, current.sessionId, 60, oldestSeq)
    if (detail !== current) return
    if (result.ok) {
      current.olderLoaded = true
      current.olderHasMore = Boolean(result.hasMore)
      current.older = [...(result.messages || []), ...current.older]
      updateProgressUi()
      renderDetail(true)
    } else {
      $('detail-banner').hidden = false
      $('detail-banner').textContent = `加载更早消息失败：${result.error || '未知错误'}`
    }
  } catch (error) {
    $('detail-banner').hidden = false
    $('detail-banner').textContent = `加载更早消息失败：${error && error.message ? error.message : error}`
  } finally {
    current.loadingOlder = false
  }
}

function hasOlderDetail() {
  return detail.olderLoaded ? detail.olderHasMore : detail.latestHasMore
}

function renderDetail(scrollToTop) {
  if (!detail) return
  const messages = mergedDetailMessages()
  const moreOlder = hasOlderDetail()
  let sig = `${moreOlder}|${detail.loadingOlder}|${detail.source}|${detail.sessionId}|${detail.banner}|`
  for (const m of messages) sig += `${m.id || m.seq}|${m.role}|${m.pending ? 'P' : 'D'}|${m.accepted ? 'A' : ''}|${m.text}\n`
  if (sig === detailSignature) return
  detailSignature = sig

  const scroll = $('detail-scroll')
  const wasAtBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 180
  const container = $('detail-messages')
  container.replaceChildren()

  if (moreOlder) {
    const btn = el('button', 'btn small older-btn', detail.loadingOlder ? '加载中…' : '加载更早消息')
    btn.disabled = detail.loadingOlder
    btn.addEventListener('click', loadDetailOlder)
    container.appendChild(btn)
  }
  if (messages.length === 0) {
    container.appendChild(emptyState(['还没有可显示的文字对话。']))
  } else {
    for (const m of messages) container.appendChild(buildMessageNode(m))
  }
  scroll.scrollTop = scrollToTop ? 0 : (wasAtBottom ? scroll.scrollHeight : scroll.scrollTop)
}

function buildMessageNode(m) {
  const mine = m.role === 'user'
  const wrap = el('div', `msg-row ${mine ? 'mine' : 'theirs'}`)
  const who = el('div', 'msg-who')
  let label
  if (mine) {
    if (m.pending) {
      label = m.local && !m.accepted ? '我 · 发送中…' : '我 · 待处理（已送达排队）'
    } else label = '我'
  } else label = '助手'
  if (m.at > 0 && !m.pending) {
    const d = new Date(m.at)
    label += ` · ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  who.textContent = label
  wrap.appendChild(who)
  const bubble = el('div', `msg-bubble ${mine ? 'user' : 'assistant'}`)
  bubble.appendChild(renderMarkdown(m.text))
  wrap.appendChild(bubble)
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
  } else if (p.lastEndReason) {
    parts.push(`上次：${kindLabel(p.lastEndReason).replace('会话', '')}`)
  }
  if (p.lastEventAt) parts.push(`最后活动 ${formatRelative(p.lastEventAt, now)}`)
  let meta = parts.join(' · ')
  if (p.detail) meta += `\n${p.detail}`
  $('detail-progress-meta').textContent = meta
}

async function sendDetailMessage() {
  if (!detail || detail.sending) return
  const input = $('detail-input')
  const text = input.value.trim()
  if (!text) return
  detail.sending = true
  const btn = $('detail-send')
  btn.disabled = true
  btn.textContent = '发送中…'
  const echo = { text, at: Date.now(), accepted: false }
  detail.localEchoes.push(echo)
  input.value = ''
  detailSignature = ''
  renderDetail(false)
  const current = detail
  try {
    const result = await api.sendMessage(current.source, current.sessionId, text)
    if (detail !== current) return
    if (result && result.ok) {
      echo.accepted = true
      detailSignature = ''
      renderDetail(false)
      setTimeout(loadDetailHistory, 300)
    } else {
      current.localEchoes = current.localEchoes.filter((e) => e !== echo)
      input.value = text
      detailSignature = ''
      renderDetail(false)
      const msg = (result && result.error) || '发送失败'
      $('detail-banner').hidden = false
      $('detail-banner').textContent = `发送失败：${msg}`
    }
  } catch (error) {
    if (detail === current) {
      current.localEchoes = current.localEchoes.filter((e) => e !== echo)
      input.value = text
      detailSignature = ''
      renderDetail(false)
      $('detail-banner').hidden = false
      $('detail-banner').textContent = `发送失败：${error && error.message ? error.message : error}`
    }
  } finally {
    current.sending = false
    if (detail === current) {
      btn.disabled = false
      btn.textContent = '发送'
    }
  }
}

function tick() {
  const now = Date.now()
  for (const node of document.querySelectorAll('[data-since]')) {
    node.textContent = formatClock(now - Number(node.dataset.since))
  }
  for (const node of document.querySelectorAll('[data-activity]')) {
    node.textContent = `最后活动 ${formatRelative(Number(node.dataset.activity), now)}`
  }
  for (const node of document.querySelectorAll('[data-endedAt]')) {
    node.textContent = `${formatRelative(Number(node.dataset.endedAt), now)}完成`
  }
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
    const note = new Notification(title, { body, icon: '/icon.png', requireInteraction: true, ...options })
    note.onclick = () => {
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
    showNotice(`${kindLabel(item.reason)} · ${item.title}`, meta || item.title, { tag: `dsm-${key}` })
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
  $('settings').hidden = !open
  $('btn-settings').setAttribute('aria-expanded', open ? 'true' : 'false')
}

async function chooseRoot() {
  const result = await api.chooseRoot()
  if (result && result.error) window.alert(result.error)
}

function wireUi() {
  $('tab-dsh').addEventListener('click', () => {
    activeSource = 'dsh'
    try { window.localStorage.setItem('dsm.source', activeSource) } catch { /* ignore */ }
    if (snapshot) renderSnapshot(snapshot)
  })
  $('tab-codex').addEventListener('click', () => {
    activeSource = 'codex'
    try { window.localStorage.setItem('dsm.source', activeSource) } catch { /* ignore */ }
    if (snapshot) renderSnapshot(snapshot)
  })
  $('btn-detail-back').addEventListener('click', closeDetail)
  $('detail-send').addEventListener('click', sendDetailMessage)
  $('detail-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      sendDetailMessage()
    }
  })
  $('btn-settings').addEventListener('click', () => setSettingsOpen(!settingsOpen))
  $('btn-settings-close').addEventListener('click', () => setSettingsOpen(false))
  $('btn-choose-root').addEventListener('click', chooseRoot)
  $('btn-banner-choose').addEventListener('click', chooseRoot)
  $('btn-open-root').addEventListener('click', () => api.openRoot())
  $('btn-test-notify').addEventListener('click', authorizeAndTestNotify)
  $('chk-login').addEventListener('change', async (event) => {
    const enabled = event.target.checked
    const actual = await api.setOpenAtLogin(enabled)
    event.target.checked = Boolean(actual)
  })
}

async function boot() {
  wireUi()
  renderNotifyStatus()
  window.addEventListener('pointerdown', () => {
    if (notificationPermission() === 'default') {
      Notification.requestPermission().then(renderNotifyStatus).catch(() => {})
    }
  }, { once: true })
  api.onSnapshot(renderSnapshot)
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
      lines.push(prefs.pairing.urls.length ? prefs.pairing.urls.join(' 或 ') : '（没有可用的局域网地址）')
      lines.push(`令牌 ${prefs.pairing.token}`)
      $('pairing-info').textContent = lines.join('\n')
    }
  } catch {
    /* ignore */
  }
  setInterval(tick, 1000)
}

boot()
