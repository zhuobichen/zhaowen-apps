/**
 * 结果形状回归：unit 被标 done 之前，结果里必须真的有一条答案。
 *
 * 过去只校验到 object 层：{}、{"items":"oops"}、{"answer":"第1题选B"} 都会被
 * 标成 done，而试卷里 paper.answers 仍是 {}。这里钉住新判据：
 * items 里至少一条「有题号且有答案」。顶层 answer 不算 —— mergeIntoPaper 只按
 * items 累积，认它就会重现「标 done 但试卷为空」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UnitQueue, hashContent, countUsableAnswers, UNIT_DONE, UNIT_FAILED } from '../units.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function freshRoot() {
  const base = join(here, '.tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'shape-'));
}

/** 模拟生产路径：isFinished 为真、collectResult 返回给定形状 */
function makeQueue(root, result) {
  return new UnitQueue({
    root,
    dispatch: async () => {},
    isFinished: () => true,
    collectResult: () => result,
  });
}

async function runWith(result) {
  const root = freshRoot();
  const q = makeQueue(root, result);
  const buf = Buffer.from(`shape-${JSON.stringify(result)}`);
  const hash = hashContent(buf);
  q.enqueue({ hash, kind: 'image', name: 'p1.png', size: buf.length });
  const unit = await q.process(hash);
  return {
    q,
    unit,
    root,
    hash,
    resultPath: join(root, hash, 'result.json'),
    paperPath: join(root, '_papers', 'default.json'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const USELESS = [
  ['空对象', {}],
  ['items 不是数组', { items: 'oops' }],
  ['items 是空数组', { items: [] }],
  ['items 里没有题号', { items: [{ brief: 'B' }] }],
  ['items 里答案是空白', { items: [{ id: '1', brief: '   ' }] }],
  ['文件都不是对象', []],
  ['读不到结果', null],
];

for (const [label, result] of USELESS) {
  test(`没有可用答案不许标 done：${label}`, async () => {
    const run = await runWith(result);
    try {
      assert.equal(run.unit.status, UNIT_FAILED, '没有答案必须落到 failed, 不能是 done');
      assert.match(run.unit.error, /没有可用答案|结果文件无效/);
      assert.equal(existsSync(run.resultPath), false, '失败的 unit 不该落 result.json');
      assert.equal(existsSync(run.paperPath), false, '失败的 unit 不该写试卷');
    } finally {
      run.cleanup();
    }
  });
}

test('新形状：items 有题号有答案 → done 并并入试卷', async () => {
  const run = await runWith({
    answer: '第1题选B',
    items: [
      { id: '1', brief: 'B', detail: '因为原文说……', type: 'choice' },
      { id: '2', brief: 'C', detail: '排除法', type: 'choice' },
    ],
    notes: '第2题原文模糊',
  });
  try {
    assert.equal(run.unit.status, UNIT_DONE);
    assert.equal(run.unit.error, null);
    assert.ok(existsSync(run.resultPath));
    const result = JSON.parse(readFileSync(run.resultPath, 'utf8'));
    assert.equal(result.answer.items.length, 2);

    const paper = JSON.parse(readFileSync(run.paperPath, 'utf8'));
    assert.equal(paper.answers['1'], 'B');
    assert.equal(paper.answers['2'], 'C');
    assert.equal(paper.details['1'], '因为原文说……');
    assert.equal(paper.notes[0].notes, '第2题原文模糊');
  } finally {
    run.cleanup();
  }
});

test('旧形状：items 只有 answer 字段 → 仍按旧格式采纳', async () => {
  const run = await runWith({ items: [{ id: '21', answer: '选D' }] });
  try {
    assert.equal(run.unit.status, UNIT_DONE);
    const paper = JSON.parse(readFileSync(run.paperPath, 'utf8'));
    assert.equal(paper.answers['21'], '选D');
  } finally {
    run.cleanup();
  }
});

test('只有顶层 answer 字符串 → 不算完成（它不会被并入试卷）', async () => {
  const run = await runWith({ answer: '第1题选B' });
  try {
    assert.equal(run.unit.status, UNIT_FAILED);
    assert.match(run.unit.error, /没有可用答案/);
  } finally {
    run.cleanup();
  }
});

test('答案条数判据本身：只数能并入试卷的 items', () => {
  assert.equal(countUsableAnswers({ items: [{ id: '1', brief: 'A' }] }), 1);
  assert.equal(countUsableAnswers({ items: [{ id: '1', brief: 'A' }, { id: '2', answer: 'B' }] }), 2);
  assert.equal(countUsableAnswers({ answer: '第1题选B' }), 0);
  assert.equal(countUsableAnswers({ answer: '  ' }), 0);
  assert.equal(countUsableAnswers({ answer: 42 }), 0);
  assert.equal(countUsableAnswers('answer'), 0);
});
