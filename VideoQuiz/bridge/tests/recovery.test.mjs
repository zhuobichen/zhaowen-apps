import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnitQueue } from '../units.mjs';

function fresh(t) {
  const root = mkdtempSync(join(tmpdir(), 'quiz-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('result that disappears after readiness is not a completed answer', async t => {
  const root = fresh(t);
  const q = new UnitQueue({ root, dispatch: async () => {}, isFinished: () => true, collectResult: () => null });
  q.enqueue({ hash: 'a', paperId: 'P' });
  assert.equal((await q.process('a')).status, 'failed');
  assert.deepEqual(q.readPaper('P').units, []);
});

test('malformed paper cannot be silently replaced by a blank paper', async t => {
  const root = fresh(t);
  const q = new UnitQueue({ root, dispatch: async () => {} });
  mkdirSync(join(root, '_papers'));
  writeFileSync(q.paperPath('P'), '{"answers":');
  q.enqueue({ hash: 'b', paperId: 'P' });
  assert.equal((await q.process('b')).status, 'failed');
  assert.equal(readFileSync(q.paperPath('P'), 'utf8'), '{"answers":');
});

test('a corrected brief does not inherit an incompatible explanation', t => {
  const q = new UnitQueue({ root: fresh(t), dispatch: async () => {} });
  q.mergeIntoPaper({ hash: '1', paperId: 'P' }, { items: [{ id: 1, brief: 'A', detail: 'why A' }] });
  const paper = q.mergeIntoPaper({ hash: '2', paperId: 'P' }, { items: [{ id: 1, brief: 'B' }] });
  assert.equal(paper.answers[1], 'B');
  assert.equal(paper.details[1], undefined);
});

test('replaying a completed unit never duplicates its notes', t => {
  const q = new UnitQueue({ root: fresh(t), dispatch: async () => {} });
  const unit = { hash: 'one', paperId: 'P' };
  q.mergeIntoPaper(unit, { notes: 'prior' });
  const result = q.mergeIntoPaper(unit, { notes: 'updated' });
  assert.deepEqual(result.notes, [{ hash: 'one', notes: 'updated' }]);
});

test('invalid state shape is backed up like invalid JSON', t => {
  const root = fresh(t);
  const original = '{"units":[]}';
  writeFileSync(join(root, 'units.json'), original);
  const q = new UnitQueue({ root, dispatch: async () => {} });
  q.enqueue({ hash: 'a', paperId: 'P' });
  const copy = readdirSync(root).find(name => name.startsWith('units.json.corrupt-'));
  assert.ok(copy);
  assert.equal(readFileSync(join(root, copy), 'utf8'), original);
  assert.equal(new UnitQueue({ root, dispatch: async () => {} }).list().length, 1);
});

test('settled promises are released without losing per-paper ordering', async t => {
  const q = new UnitQueue({ root: fresh(t), dispatch: async () => {} });
  const order = [];
  await Promise.all([q.runInPaper('1', async () => order.push('first')),
    q.runInPaper('1', async () => order.push('second'))]);
  assert.deepEqual(order, ['first', 'second']);
  assert.equal(q.paperChains.size, 0);
});

test('a failed first state write does not leave a permanently running unit', async t => {
  const q = new UnitQueue({ root: fresh(t), dispatch: async () => {} });
  q.enqueue({ hash: 'a', paperId: 'P' });
  const save = q.save.bind(q);
  q.save = () => { q.save = save; throw new Error('write interrupted'); };
  assert.equal((await q.process('a')).status, 'failed');
  assert.equal((await q.process('a')).status, 'done');
});

test('an empty correction does not erase a known answer', t => {
  const q = new UnitQueue({ root: fresh(t), dispatch: async () => {} });
  q.mergeIntoPaper({ hash: '1', paperId: 'P' }, { items: [{ id: 1, brief: 'A' }] });
  const paper = q.mergeIntoPaper({ hash: '2', paperId: 'P' }, { items: [{ id: 1, brief: '' }] });
  assert.equal(paper.answers[1], 'A');
});
