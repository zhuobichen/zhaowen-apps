import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { readDshDialog, readDshHistory, readCodexHistory, dshDialogFromEvent } from '../src/history.js'
import { CodexScanner } from '../src/codex.js'
import { SessionScanner } from '../src/monitor.js'

function zstdLine(obj) {
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(obj) + '\n'))
}

function makeFile(root, rel, frames) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.concat(frames.map(zstdLine)))
  return file
}

test('DSH 历史只保留真实用户文本与助手最终文字，过滤工具/推理/系统注入', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-hist-'))
  try {
    const file = makeFile(root, path.join('ws', 'session-abc12345', 'session.v4.jsonl.zstd'), [
      { type: 'session', version: 4, id: 'session-abc12345', cwd: 'D:\\work\\demo', isSeeded: false, delegationDepth: 0 },
      { type: 'session/title', seq: 0, time: 1000, data: { title: '真实标题' } },
      { type: 'user/message', seq: 1, time: 1001, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } },
      { type: 'user/message', seq: 2, time: 1002, data: { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '应该是注入的' }] } },
      { type: 'user/message', seq: 3, time: 1003, data: { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: '时间注入' }] } },
      { type: 'assistant/message', seq: 4, time: 1004, data: { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'pwsh', arguments: 'secret-tool-args' }] } } },
      { type: 'assistant/message', seq: 5, time: 1005, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '思考过程' }, { type: 'text', text: '我查一下' }, { type: 'tool-call', name: 'read' }] } } },
      { type: 'assistant/message', seq: 6, time: 1006, data: { message: { role: 'assistant', content: [{ type: 'text', text: '结论是 A' }] } } },
      { type: 'user/message', seq: 7, time: 1007, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第二条' }] } },
    ])
    const result = readDshDialog(file, { limit: 10 })
    assert.equal(result.messages.length, 4)
    assert.deepEqual(result.messages.map((m) => `${m.role}:${m.text}`), ['user:你好', 'assistant:我查一下', 'assistant:结论是 A', 'user:第二条'])
    assert.equal(result.messages.some((m) => /secret|工具|思考过程/.test(m.text)), false)
    assert.equal(result.title, '真实标题')

    const hist = readDshHistory({ sessionsRoot: root, sessionId: 'session-abc12345', limit: 2 })
    assert.equal(hist.ok, true)
    assert.deepEqual(hist.messages.map((m) => m.text), ['结论是 A', '第二条'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('DSH 历史：source kind 缺失时允许，但非 user 来源都不展示', () => {
  const a = dshDialogFromEvent({ type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '旧格式' }] } })
  assert.equal(a.text, '旧格式')
  const b = dshDialogFromEvent({ type: 'user/message', seq: 2, time: 1, data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: '别展示' }] } })
  assert.equal(b, null)
})

test('DSH 历史分页：最近 20 条 + before 游标能继续向前翻到开头', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-page-'))
  try {
    const events = [{ type: 'session', version: 4, id: 'session-page1234', cwd: 'D:\\work\\demo', isSeeded: false, delegationDepth: 0 }]
    for (let i = 0; i < 130; i++) {
      events.push(i % 2 === 0
        ? { type: 'user/message', seq: i, time: 1000 + i, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `问 ${i}` }] } }
        : { type: 'assistant/message', seq: i, time: 1000 + i, data: { message: { role: 'assistant', content: [{ type: 'text', text: `答 ${i}` }] } } })
    }
    const file = makeFile(root, path.join('ws', 'session-page1234', 'session.v4.jsonl.zstd'), events)
    let page = readDshDialog(file, { limit: 20 })
    assert.equal(page.messages.length, 20)
    assert.equal(page.messages[0].text, '问 110')
    assert.equal(page.messages[19].text, '答 129')
    assert.equal(page.hasMore, true)
    assert.equal(page.oldestSeq, 110)
    let before = page.oldestSeq
    let all = page.messages.slice()
    let rounds = 0
    while (page.hasMore && rounds < 10) {
      page = readDshDialog(file, { limit: 20, beforeSeq: before })
      if (!page.messages.length) break
      all = page.messages.concat(all)
      before = page.oldestSeq
      rounds++
    }
    assert.equal(all.length, 130)
    assert.equal(all[0].text, '问 0')
    assert.equal(all[all.length - 1].text, '答 129')
    assert.equal(page.hasMore, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('DSH 显示元数据与 WebUI 对齐：工作区标题和投影缓存标题，且隐藏归档会话', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-meta-'))
  try {
    makeFile(root, path.join('sessions', 'ws', 'session-meta1234', 'session.v4.jsonl.zstd'), [
      { type: 'session', version: 4, id: 'session-meta1234', cwd: 'D:\\work\\demo', isSeeded: false, delegationDepth: 0 },
      { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
      { type: 'session/title', seq: 1, time: 1001, data: { title: '日志里的旧标题' } },
    ])
    makeFile(root, path.join('sessions', 'ws', 'session-arch1234', 'session.v4.jsonl.zstd'), [
      { type: 'session', version: 4, id: 'session-arch1234', cwd: 'D:\\work\\demo', isSeeded: false, delegationDepth: 0 },
      { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    ])
    fs.mkdirSync(path.join(root, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    fs.mkdirSync(path.join(root, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(root, 'storages', 'workspace.json'), JSON.stringify({
      global: { archivedSessionIds: ['session-arch1234'] },
      tables: { workspaces: { w1: { title: '个人管理', sessionIds: ['session-meta1234', 'session-arch1234'] } } },
    }))
    fs.writeFileSync(path.join(root, 'storages', 'session_projcache', 'sessions', 'session-meta1234.json'), JSON.stringify({
      record: { rows: { title: { val: 'WebUI 显示标题' } } },
    }))
    const scanner = new SessionScanner({ sessionsRoot: path.join(root, 'sessions'), now: () => 5000, scanStartTime: 5 })
    const snap = scanner.scan().snapshot
    assert.equal(snap.running.length, 1)
    assert.equal(snap.running[0].title, 'WebUI 显示标题')
    assert.equal(snap.running[0].workspace, '个人管理')
    const hist = readDshHistory({ sessionsRoot: path.join(root, 'sessions'), sessionId: 'session-meta1234', limit: 10 })
    assert.equal(hist.title, 'WebUI 显示标题')
    assert.equal(hist.workspace, '个人管理')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function codexLine(timestamp, type, payload) {
  return { timestamp, type, payload }
}

test('Codex 监控：解析 task 状态与用时，历史只含用户/助手文字，不含工具调用和输出', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-codex-'))
  try {
    const id = '11111111-2222-3333-4444-555555555555'
    const file = path.join(root, 'sessions', '2026', '12', '31', `rollout-2026-12-31T01-00-00-${id}.jsonl`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const lines = [
      codexLine('2026-12-31T01:00:00.000Z', 'session_meta', { id, timestamp: '2026-12-31T01:00:00.000Z', cwd: 'D:\\work\\codex-demo', originator: 'codex_cli_rs' }),
      codexLine('2026-12-31T01:00:01.000Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '帮我查一下' }] }),
      codexLine('2026-12-31T01:00:02.000Z', 'response_item', { type: 'function_call', name: 'pwsh', arguments: '{"secret":"工具参数不应出现"}' }),
      codexLine('2026-12-31T01:00:03.000Z', 'response_item', { type: 'function_call_output', output: '工具输出不应出现' }),
      codexLine('2026-12-31T01:00:04.000Z', 'response_item', { type: 'reasoning', content: [{ type: 'summary_text', text: '推理不应出现' }] }),
      codexLine('2026-12-31T01:00:05.000Z', 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好的，结论如下。' }] }),
      codexLine('2026-12-31T01:00:01.000Z', 'event_msg', { type: 'task_started', turn_id: 't1' }),
      codexLine('2026-12-31T01:01:01.000Z', 'event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: '好的，结论如下。' }),
    ]
    fs.writeFileSync(file, lines.map((x) => JSON.stringify(x)).join('\n') + '\n')
    const now = Date.parse('2026-12-31T02:00:00.000Z')
    const scanner = new CodexScanner({ rootDir: root, now: () => now, scanStartTime: 0 })
    const first = scanner.scan()
    assert.equal(first.snapshot.running.length, 0)
    assert.equal(first.snapshot.completed.length, 1)
    const item = first.snapshot.completed[0]
    assert.equal(item.source, 'codex')
    assert.equal(item.sessionId, id)
    assert.equal(item.title, '帮我查一下')
    assert.equal(item.workspace, 'codex-demo')
    assert.equal(item.reason, 'completed')
    assert.equal(item.durationMs, 60000)
    assert.equal(first.completions.length, 1)

    // 同一份日志重复扫描不应重复通知
    assert.equal(scanner.scan().completions.length, 0)

    // 追加第二轮开始标记 → running
    fs.appendFileSync(file, JSON.stringify(codexLine('2026-12-31T01:10:00.000Z', 'event_msg', { type: 'task_started', turn_id: 't2' })) + '\n')
    const second = scanner.scan()
    assert.equal(second.snapshot.running.length, 1)
    assert.equal(second.snapshot.running[0].sessionId, id)
    assert.equal(second.snapshot.completed.length, 0)

    // 追加第二轮结束标记 → 只补发一次
    fs.appendFileSync(file, JSON.stringify(codexLine('2026-12-31T01:10:30.000Z', 'event_msg', { type: 'task_complete', turn_id: 't2' })) + '\n')
    const third = scanner.scan()
    assert.equal(third.snapshot.running.length, 0)
    assert.equal(third.snapshot.completed.length, 1)
    assert.equal(third.completions.length, 1)
    assert.equal(third.completions[0].workspace, 'codex-demo')
    assert.equal(third.completions[0].durationMs, 30000)

    const hist = readCodexHistory({ codexRoot: root, sessionId: id, limit: 10 })
    assert.equal(hist.ok, true)
    assert.deepEqual(hist.messages.map((m) => `${m.role}:${m.text}`), ['user:帮我查一下', 'assistant:好的，结论如下。'])
    assert.equal(JSON.stringify(hist).includes('工具'), false)
    assert.equal(JSON.stringify(hist).includes('推理'), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Codex 历史：跳过注入上下文与系统消息', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-codex2-'))
  try {
    const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const file = path.join(root, 'sessions', '2026', '12', '31', `rollout-2026-12-31T01-00-00-${id}.jsonl`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const lines = [
      codexLine('2026-12-31T01:00:00.000Z', 'session_meta', { id, cwd: '/work' }),
      codexLine('2026-12-31T01:00:01.000Z', 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '系统上下文' }] }),
      codexLine('2026-12-31T01:00:02.000Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<app-context>环境</app-context>' }] }),
      codexLine('2026-12-31T01:00:03.000Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '真正的问题' }] }),
      codexLine('2026-12-31T01:00:04.000Z', 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '回答' }] }),
    ]
    fs.writeFileSync(file, lines.map((x) => JSON.stringify(x)).join('\n') + '\n')
    const hist = readCodexHistory({ codexRoot: root, sessionId: id, limit: 10 })
    assert.equal(hist.ok, true)
    assert.deepEqual(hist.messages.map((m) => m.text), ['真正的问题', '回答'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
