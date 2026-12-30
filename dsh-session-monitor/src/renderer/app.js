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
let lastListSignature = ''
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

/* ---------------- 渲染 ---------------- */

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

function buildRunningRow(item) {
  const row = el('div', 'row running-row')
  row.append(el('span', 'status-dot running'))

  const body = el('div', 'row-body')
  const title = el('div', 'row-title', item.title || '未命名会话')
  title.title = item.title || ''
  body.appendChild(title)

  const meta = el('div', 'row-meta')
  if (item.source === 'codex') meta.appendChild(el('span', 'chip', 'Codex'))
  if (item.workspace) {
    const ws = el('span', 'workspace', item.workspace)
    ws.title = item.cwd || item.workspace
    meta.appendChild(ws)
    meta.appendChild(el('span', 'sep', '·'))
  }
  const activity = el('span', 'last-activity mono')
  activity.dataset.activity = String(item.lastActivityAt || Date.now())
  meta.appendChild(activity)
  if (item.quietMs > 5 * 60 * 1000) {
    const chip = el('span', 'chip warn', '较久无新动静')
    chip.title = '会话仍在运行，但日志已经有一阵子没有新事件（可能在等工具或模型）'
    meta.appendChild(chip)
  }
  body.appendChild(meta)

  const side = el('span', 'row-side')
  side.dataset.since = String(item.runningSince || item.lastActivityAt || Date.now())
  row.append(body, side)
  return row
}

function buildDoneRow(item) {
  const row = el('div', 'row done-row')
  const chipInfo = REASON_CHIP[item.reason]
  const cls = item.reason === 'completed' || !chipInfo ? 'completed' : chipInfo.cls
  const icon = el('span', `status-check ${cls}`)
  icon.appendChild(cls === 'completed' ? checkIcon() : warnIcon())
  row.appendChild(icon)

  const body = el('div', 'row-body')
  const title = el('div', 'row-title', item.title || '未命名会话')
  title.title = item.title || ''
  body.appendChild(title)

  const meta = el('div', 'row-meta')
  if (item.source === 'codex') meta.appendChild(el('span', 'chip', 'Codex'))
  if (item.workspace) {
    const ws = el('span', 'workspace', item.workspace)
    ws.title = item.cwd || item.workspace
    meta.appendChild(ws)
    meta.appendChild(el('span', 'sep', '·'))
  }
  const relative = el('span', 'mono')
  relative.dataset.endedAt = String(item.endedAt || Date.now())
  meta.appendChild(relative)
  if (item.durationMs !== null && item.durationMs !== undefined) {
    meta.appendChild(el('span', 'sep', '·'))
    meta.appendChild(el('span', '', `用时 ${formatDuration(item.durationMs)}`))
  }
  if (chipInfo) meta.appendChild(el('span', `chip ${chipInfo.cls}`, chipInfo.text))
  body.appendChild(meta)

  row.appendChild(body)
  return row
}

function emptyState(lines) {
  const box = el('div', 'empty')
  const mark = el('span', 'empty-mark', '◦')
  box.appendChild(mark)
  for (const line of lines) box.appendChild(el('div', '', line))
  return box
}

function renderSnapshot(next) {
  if (!next) return
  snapshot = next
  const running = Array.isArray(next.running) ? next.running : []
  const completed = Array.isArray(next.completed) ? next.completed : []

  // 顶部状态胶囊
  const pill = $('state-pill')
  const pillText = $('state-pill-text')
  if (running.length > 0) {
    pill.classList.remove('idle')
    pill.classList.add('active')
    pillText.textContent = `${running.length} 个运行中`
  } else {
    pill.classList.remove('active')
    pill.classList.add('idle')
    pillText.textContent = '全部空闲'
  }
  $('running-count').textContent = String(running.length)
  $('done-count').textContent = String(completed.length)

  // 找不到目录的横幅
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

  // 列表内容没变就不重建 DOM（避免每 1.5 秒重播一次入场动画）
  const signature = JSON.stringify([next.sessionsRoot, running, completed])
  if (signature !== lastListSignature) {
    lastListSignature = signature

    // 运行中
    const runningList = $('running-list')
    runningList.replaceChildren()
    if (running.length === 0) {
      runningList.appendChild(emptyState(['没有正在运行的会话。', '安静。完成时这里会出现，并弹一条通知。']))
    } else {
      for (const item of running) runningList.appendChild(buildRunningRow(item))
    }

    // 最近完成
    const doneList = $('done-list')
    doneList.replaceChildren()
    if (completed.length === 0) {
      doneList.appendChild(emptyState(['暂无最近完成的会话。']))
    } else {
      for (const item of completed.slice(0, 40)) doneList.appendChild(buildDoneRow(item))
    }
  }

  handleCompletions(completed)
  tick()
}

/* ---------------- 桌面通知（浏览器 Notification API） ---------------- */

function completionKey(item) {
  return `${item.sessionId}|${item.endedAt}|${item.reason}`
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
    const note = new Notification(title, {
      body,
      icon: '/icon.png',
      requireInteraction: true,
      ...options,
    })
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
    const kindLabel = item.reason === 'completed'
      ? '会话完成'
      : item.reason === 'error'
        ? '会话出错'
        : item.reason === 'aborted' || item.reason === 'interrupted'
          ? '会话中断'
          : '会话结束'
    const meta = [item.workspace, item.durationMs ? `用时 ${formatDuration(item.durationMs)}` : ''].filter(Boolean).join(' · ')
    showNotice(`${kindLabel} · ${item.title}`, meta || item.title, { tag: `dsm-${key}` })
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
    showNotice('DSH 会话监视器', '测试通知：会话完成时会像这样提醒你。', { tag: 'dsm-test' })
  } else {
    window.alert('通知未获授权。请在浏览器/系统通知设置里允许本应用后重试。')
  }
}

function tick() {
  const now = Date.now()
  for (const node of document.querySelectorAll('[data-since]')) {
    const since = Number(node.dataset.since)
    node.textContent = formatClock(now - since)
  }
  for (const node of document.querySelectorAll('[data-activity]')) {
    const at = Number(node.dataset.activity)
    node.textContent = `最后活动 ${formatRelative(at, now)}`
  }
  for (const node of document.querySelectorAll('[data-endedAt]')) {
    const at = Number(node.dataset.endedAt)
    node.textContent = `${formatRelative(at, now)}完成`
  }
}

/* ---------------- 设置 ---------------- */

const settingsPanel = $('settings')
const settingsButton = $('btn-settings')
let settingsOpen = false

function setSettingsOpen(open) {
  settingsOpen = open
  settingsPanel.hidden = !open
  settingsButton.setAttribute('aria-expanded', open ? 'true' : 'false')
}

async function chooseRoot() {
  const result = await api.chooseRoot()
  if (result && result.error) {
    window.alert(result.error)
  }
}

function wireUi() {
  settingsButton.addEventListener('click', () => setSettingsOpen(!settingsOpen))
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
  // 首次任意点击时顺手申请一次通知权限（浏览器要求用户手势）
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
    /* 偏好读取失败不影响主功能 */
  }
  setInterval(tick, 1000)
}

boot()
