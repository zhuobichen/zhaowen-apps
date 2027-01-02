/**
 * Read the DeepSeek account balance that the DSH balance plugin keeps in
 * `$DSH_HOME/plugins/dsh-balance/state.json`.  The monitor never talks to the
 * balance API or reads API keys itself; it only surfaces the plugin's reading.
 */
import fs from 'node:fs'
import path from 'node:path'

export function ageText(ms) {
  const minutes = Math.round(Math.max(0, Number(ms) || 0) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} 小时前`
  return `${Math.round(hours / 24)} 天前`
}

export function readDshBalance({ dshHome, now = Date.now() } = {}) {
  const file = path.join(dshHome || '', 'plugins', 'dsh-balance', 'state.json')
  let data
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {
      ok: true,
      available: false,
      kind: 'unavailable',
      amount: null,
      total: null,
      atMs: 0,
      note: '',
      ageMs: 0,
      line: 'DeepSeek 余额未读取（电脑端需安装并加载 DSH 余额插件）',
    }
  }
  const r = data && typeof data.reading === 'object' && data.reading !== null ? data.reading : {}
  const kind = typeof r.kind === 'string' ? r.kind : 'pending'
  const amount = typeof r.amount === 'string' && r.amount ? r.amount : null
  const total = Number.isFinite(r.total) ? r.total : null
  const atMs = Number.isFinite(r.atMs) ? r.atMs : 0
  const note = typeof r.note === 'string' ? r.note : ''
  const available = kind === 'ok' && amount !== null
  const ageMs = atMs > 0 ? Math.max(0, now - atMs) : 0
  let line
  if (available) line = `DeepSeek 余额 ${amount}${atMs > 0 ? ` · ${ageText(ageMs)}` : ''}`
  else if (kind === 'pending') line = 'DeepSeek 余额读取中…'
  else line = `DeepSeek 余额不可用${note ? '：' + note : ''}`
  return { ok: true, available, kind, amount, total, atMs, note, ageMs, line }
}
