import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { SessionScanner, LOG_FILE_NAME } from '../src/monitor.js'

const TEST_TMP = path.join(import.meta.dirname, '..', '.test-tmp')
function makeRoot(t) {
  fs.mkdirSync(TEST_TMP, { recursive: true })
  const root = fs.mkdtempSync(path.join(TEST_TMP, 'run-'))
  if (t && typeof t.after === 'function') t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function header({ id = 'session-abc', cwd = 'D:\\work\\demo', depth = 0 } = {}) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt: 1000,
    cwd,
    isSeeded: false,
    delegationDepth: depth,
    agentPreset: 'default',
  }
}

function buildFile(root, workspace, dirName, events) {
  const dir = path.join(root, workspace, dirName)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, LOG_FILE_NAME)
  const frames = events.map((e) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n')))
  fs.writeFileSync(file, Buffer.concat(frames))
  return file
}

function appendEvents(file, events) {
  const frames = events.map((e) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n')))
  fs.appendFileSync(file, Buffer.concat(frames))
}

function ev(seq, time, type, data = {}) {
  return { type, seq, time, data }
}

test('running -> completed: 检测到 turn/end 只通知一次，并带标题与用时', (t) => {
  const root = makeRoot(t)
  let now = 50_000
  const t0 = now
  const file = buildFile(root, '--D-work-demo--', 'session-abc', [
    header(),
    ev(0, t0 - 10_000, 'turn/start', { turn: 1 }),
    ev(1, t0 - 9_000, 'user/message', { content: [], role: 'user' }),
    ev(2, t0 - 8_000, 'session/title', { title: '写周报' }),
  ])

  const scanner = new SessionScanner({ sessionsRoot: root, now: () => now, scanStartTime: t0 })
  let result = scanner.scan()
  assert.deepEqual(result.completions, [])
  assert.equal(result.snapshot.running.length, 1)
  assert.equal(result.snapshot.running[0].title, '写周报')
  assert.equal(result.snapshot.running[0].workspace, 'demo')
  assert.equal(result.snapshot.running[0].runningSince, t0 - 10_000)
  assert.equal(result.snapshot.completed.length, 0)

  now = t0 + 2_000
  appendEvents(file, [ev(3, t0 + 1_000, 'turn/end', { turn: 1, reason: { kind: 'completed' } })])
  result = scanner.scan()
  assert.equal(result.completions.length, 1)
  const c = result.completions[0]
  assert.equal(c.sessionId, 'session-abc')
  assert.equal(c.title, '写周报')
  assert.equal(c.workspace, 'demo')
  assert.equal(c.reason, 'completed')
  assert.equal(c.durationMs, 11_000)
  assert.equal(c.endedAt, t0 + 1_000)
  assert.equal(result.snapshot.running.length, 0)
  assert.equal(result.snapshot.completed.length, 1)
  assert.equal(result.snapshot.completed[0].reason, 'completed')

  // 再扫一次不重复通知
  now = t0 + 3_000
  result = scanner.scan()
  assert.deepEqual(result.completions, [])

  // 第二轮：再次运行 → 再完成，通知第二次
  now = t0 + 4_000
  appendEvents(file, [
    ev(4, t0 + 4_000, 'turn/start', { turn: 2 }),
    ev(5, t0 + 4_500, 'turn/end', { turn: 2, reason: { kind: 'error' } }),
  ])
  result = scanner.scan()
  assert.equal(result.completions.length, 1)
  assert.equal(result.completions[0].reason, 'error')
  assert.equal(result.completions[0].durationMs, 500)
  assert.equal(result.snapshot.completed[0].reason, 'error')
})

test('子代理会话（delegationDepth > 0）既不展示也不通知', (t) => {
  const root = makeRoot(t)
  let now = 10_000
  const file = buildFile(root, 'ws', 'session-child', [
    header({ id: 'session-child', depth: 1 }),
    ev(0, 9_000, 'turn/start', { turn: 1 }),
    ev(1, 9_100, 'session/title', { title: '子代理' }),
  ])
  const scanner = new SessionScanner({ sessionsRoot: root, now: () => now, scanStartTime: 10_000 })
  let result = scanner.scan()
  assert.equal(result.snapshot.running.length, 0)
  now = 11_000
  appendEvents(file, [ev(2, 10_500, 'turn/end', { turn: 1, reason: { kind: 'completed' } })])
  result = scanner.scan()
  assert.equal(result.completions.length, 0)
  assert.equal(result.snapshot.completed.length, 0)
})

test('启动前已完成的会话不补发通知，但会出现在「最近完成」里', (t) => {
  const root = makeRoot(t)
  let now = 100_000
  buildFile(root, 'ws', 'session-old', [
    header({ id: 'session-old' }),
    ev(0, 90_000, 'turn/start', { turn: 1 }),
    ev(1, 91_000, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(2, 91_500, 'session/title', { title: '旧会话' }),
  ])
  const scanner = new SessionScanner({ sessionsRoot: root, now: () => now, scanStartTime: 100_000 })
  const result = scanner.scan()
  assert.equal(result.completions.length, 0)
  assert.equal(result.snapshot.running.length, 0)
  assert.equal(result.snapshot.completed.length, 1)
  assert.equal(result.snapshot.completed[0].title, '旧会话')
  assert.equal(result.snapshot.completed[0].durationMs, 1_000)
})

test('启动后才完成、但第一次被扫描时已经结束的新会话：通知一次', (t) => {
  const root = makeRoot(t)
  let now = 100_000
  const scanner = new SessionScanner({ sessionsRoot: root, now: () => now, scanStartTime: 100_000 })
  now = 105_000
  buildFile(root, 'ws', 'session-fast', [
    header({ id: 'session-fast' }),
    ev(0, 101_000, 'turn/start', { turn: 1 }),
    ev(1, 102_000, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(2, 102_100, 'session/title', { title: '很快的会话' }),
  ])
  const result = scanner.scan()
  assert.equal(result.completions.length, 1)
  assert.equal(result.completions[0].title, '很快的会话')
  // 后续扫描不重复
  const again = scanner.scan()
  assert.equal(again.completions.length, 0)
})

test('增量帧只写了一半时不崩溃，补全后正常识别', (t) => {
  const root = makeRoot(t)
  let now = 50_000
  const t0 = now
  const file = buildFile(root, 'ws', 'session-half', [
    header({ id: 'session-half' }),
    ev(0, t0 - 2_000, 'turn/start', { turn: 1 }),
  ])
  const scanner = new SessionScanner({ sessionsRoot: root, now: () => now, scanStartTime: t0 })
  let result = scanner.scan()
  assert.equal(result.snapshot.running.length, 1)

  const frame = zlib.zstdCompressSync(Buffer.from(JSON.stringify(ev(1, t0 + 100, 'turn/end', { turn: 1, reason: { kind: 'completed' } })) + '\n'))
  fs.appendFileSync(file, frame.subarray(0, Math.floor(frame.length / 2)))
  now = t0 + 200
  result = scanner.scan() // 半帧：解压失败但不应抛错，也不应误报完成
  assert.equal(result.completions.length, 0)
  assert.equal(result.snapshot.running.length, 1)

  fs.appendFileSync(file, frame.subarray(Math.floor(frame.length / 2)))
  now = t0 + 300
  result = scanner.scan()
  assert.equal(result.completions.length, 1)
  assert.equal(result.snapshot.running.length, 0)
})

test('标题在运行中更新；多个会话按开始/结束时间排序', (t) => {
  const root = makeRoot(t)
  let now = 200_000
  const t0 = now
  const a = buildFile(root, 'ws', 'session-a', [
    header({ id: 'session-a', cwd: 'D:\\work\\alpha' }),
    ev(0, t0 - 5_000, 'turn/start', { turn: 1 }),
    ev(1, t0 - 4_000, 'session/title', { title: '旧标题' }),
  ])
  buildFile(root, 'ws', 'session-b', [
    header({ id: 'session-b', cwd: 'D:\\work\\beta' }),
    ev(0, t0 - 1_000, 'turn/start', { turn: 1 }),
    ev(1, t0 - 500, 'session/title', { title: '另一个' }),
  ])
  const scanner = new SessionScanner({ sessionsRoot: root, now: () => now, scanStartTime: t0 })
  let result = scanner.scan()
  assert.equal(result.snapshot.running.length, 2)
  assert.deepEqual(result.snapshot.running.map((r) => r.sessionId), ['session-a', 'session-b'])
  assert.equal(result.snapshot.running[0].workspace, 'alpha')

  appendEvents(a, [ev(2, t0 + 10, 'session/title', { title: '新标题' })])
  now = t0 + 20
  result = scanner.scan()
  assert.equal(result.snapshot.running.find((r) => r.sessionId === 'session-a').title, '新标题')
  assert.equal(result.completions.length, 0)
})

test('quietMs 反映最后活动距今时长', (t) => {
  const root = makeRoot(t)
  let now = 100_000
  const t0 = now
  buildFile(root, 'ws', 'session-q', [
    header({ id: 'session-q' }),
    ev(0, t0 - 3_000, 'turn/start', { turn: 1 }),
  ])
  const scanner = new SessionScanner({ sessionsRoot: root, now: () => now, scanStartTime: t0 })
  now = t0 + 600_000 // 10 分钟后
  const result = scanner.scan()
  assert.equal(result.snapshot.running.length, 1)
  assert.ok(result.snapshot.running[0].quietMs >= 600_000)
})
