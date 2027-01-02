/**
 * 扫描工作线程：DSH + Codex 会话状态统一快照，把文件读取/解压/解析挪出主进程。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { SessionScanner, emptySnapshot } from './monitor.js'
import { CodexScanner } from './codex.js'

const dshScanner = workerData.sessionsRoot ? new SessionScanner({ sessionsRoot: workerData.sessionsRoot }) : null
const codexScanner = new CodexScanner({ rootDir: workerData.codexRoot })

let lastDsh = { snapshot: emptySnapshot(null, 'NO_ROOT'), completions: [] }
let lastCodex = { snapshot: { updatedAt: 0, codexRoot: workerData.codexRoot || '', running: [], completed: [], all: [], subagents: [] }, completions: [] }

function tick() {
  try {
    const errors = []
    let dsh = lastDsh
    let codex = lastCodex
    if (dshScanner) {
      try {
        dsh = dshScanner.scan()
        lastDsh = dsh
      } catch (error) {
        errors.push('DSH: ' + (error && error.message ? error.message : String(error)))
      }
    }
    if (codexScanner) {
      try {
        codex = codexScanner.scan()
        lastCodex = codex
      } catch (error) {
        errors.push('Codex: ' + (error && error.message ? error.message : String(error)))
      }
    }
    const running = [...dsh.snapshot.running, ...codex.snapshot.running]
      .sort((a, b) => (a.runningSince || 0) - (b.runningSince || 0))
    const completed = [...dsh.snapshot.completed, ...codex.snapshot.completed]
      .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0))
    const all = [...(dsh.snapshot.all || []), ...(codex.snapshot.all || [])]
      .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
    const subagents = [...(dsh.snapshot.subagents || []), ...(codex.snapshot.subagents || [])]
    const snapshot = {
      ...dsh.snapshot,
      updatedAt: dsh.snapshot.updatedAt,
      codexRoot: codex.snapshot.codexRoot,
      sources: {
        dsh: { running: dsh.snapshot.running.length, completed: dsh.snapshot.completed.length, total: (dsh.snapshot.all || []).length },
        codex: { running: codex.snapshot.running.length, completed: codex.snapshot.completed.length, total: (codex.snapshot.all || []).length },
      },
      running,
      completed,
      all,
      subagents,
      scan: { ok: errors.length === 0, error: errors.join('; '), at: Date.now() },
    }
    const completions = [...dsh.completions, ...codex.completions]
    parentPort.postMessage({ type: 'scan', snapshot, completions })
  } catch (error) {
    parentPort.postMessage({ type: 'error', message: error && error.message ? error.message : String(error) })
  }
}

tick()
setInterval(tick, workerData.pollMs || 1500)
