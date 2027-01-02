/**
 * 历史读取工作线程：把 readHistory 移出 HTTP 主线程；按文件长度/修改时间与查询参数缓存，
 * 内容不变时不重复解析。
 */
import fs from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { readHistory, findDshSessionFile, findCodexFile } from './history.js'

const cache = new Map()

function statKey(req) {
  try {
    let file = ''
    if (req.source === 'codex') {
      file = findCodexFile(req.codexRoot, req.sessionId) || ''
    } else {
      const found = findDshSessionFile(req.sessionsRoot, req.sessionId)
      file = found ? found.file : ''
    }
    if (!file) return 'missing'
    const st = fs.statSync(file)
    return `${file}|${st.size}|${st.mtimeMs}`
  } catch {
    return 'missing'
  }
}

parentPort.on('message', (message) => {
  if (!message || message.type !== 'history') return
  const req = message.req || {}
  try {
    const key = JSON.stringify([req.source || 'dsh', req.sessionId, req.limit || '', req.before || ''])
    const sk = statKey(req)
    const hit = cache.get(key)
    if (hit && hit.sk === sk) {
      parentPort.postMessage({ id: message.id, result: hit.result })
      return
    }
    const result = readHistory(req)
    if (result && result.ok) {
      cache.set(key, { sk, result })
      if (cache.size > 80) cache.delete(cache.keys().next().value)
    }
    parentPort.postMessage({ id: message.id, result })
  } catch (error) {
    parentPort.postMessage({
      id: message.id,
      result: {
        ok: false,
        code: 'HISTORY_READ_FAILED',
        error: error && error.message ? error.message : String(error),
      },
    })
  }
})
