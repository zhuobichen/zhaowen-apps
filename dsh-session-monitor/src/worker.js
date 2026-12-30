/**
 * 扫描工作线程：把文件读取/解压/解析挪出主进程，窗口和托盘不被大日志卡住。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { SessionScanner } from './monitor.js'

const scanner = new SessionScanner({ sessionsRoot: workerData.sessionsRoot })

function tick() {
  try {
    const result = scanner.scan()
    parentPort.postMessage({ type: 'scan', snapshot: result.snapshot, completions: result.completions })
  } catch (error) {
    parentPort.postMessage({ type: 'error', message: error && error.message ? error.message : String(error) })
  }
}

tick()
setInterval(tick, workerData.pollMs || 1500)
