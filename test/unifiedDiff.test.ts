import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseAgentAction } from '../src/agentRunner.js';
import { parseChangeProposal } from '../src/diffProposal.js';
import { applyFileDiffs, rollbackFileDiffs } from '../src/patches.js';
import { createReviewSelections, narrowReviewedDiffs } from '../src/review.js';
import { parseUnifiedDiff, resolveUnifiedDiff, UnifiedDiffError } from '../src/unifiedDiff.js';

const current = (entries: Record<string, string | null>) => new Map(Object.entries(entries));

test('applies a single-hunk patch with exact context', () => {
  const diffs = resolveUnifiedDiff(
    [
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,3 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      ' export { a, b };',
    ].join('\n'),
    current({ 'src/app.ts': 'const a = 1;\nconst b = 2;\nexport { a, b };\n' }),
  );
  assert.deepEqual(diffs, [
    {
      path: 'src/app.ts',
      before: 'const a = 1;\nconst b = 2;\nexport { a, b };\n',
      after: 'const a = 1;\nconst b = 3;\nexport { a, b };\n',
      isNew: false,
    },
  ]);
});

test('multi-file, multi-hunk patch with drifted line numbers (unique offset)', () => {
  const before = ['// header', '// more', 'one', 'two', 'three', 'four', 'five'].join('\n') + '\n';
  const diffs = resolveUnifiedDiff(
    [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,3 +1,3 @@',
      ' one',
      '-two',
      '+TWO',
      ' three',
      '@@ -5,1 +5,2 @@',
      ' five',
      '+six',
      '--- a/b.txt',
      '+++ b/b.txt',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
    ].join('\n'),
    current({ 'a.txt': before, 'b.txt': 'old\n' }),
  );
  assert.equal(diffs.length, 2);
  assert.equal(
    diffs[0]!.after,
    ['// header', '// more', 'one', 'TWO', 'three', 'four', 'five', 'six'].join('\n') + '\n',
  );
  assert.equal(diffs[1]!.after, 'new\n');
});

test('context mismatch and ambiguous context reject the whole patch', () => {
  assert.throws(
    () =>
      resolveUnifiedDiff(
        '--- a/x.txt\n+++ b/x.txt\n@@ -1,2 +1,2 @@\n nope\n-old\n+new',
        current({ 'x.txt': 'yes\nold\n' }),
      ),
    (error: unknown) => error instanceof UnifiedDiffError && /does not match/.test(error.message),
  );
  assert.throws(
    () =>
      resolveUnifiedDiff(
        '--- a/x.txt\n+++ b/x.txt\n@@ -9,2 +9,2 @@\n same\n-old\n+new',
        current({ 'x.txt': 'same\nold\nsame\nold\n' }),
      ),
    /ambiguous/,
  );
});

test('creates and deletes files via /dev/null', () => {
  const diffs = resolveUnifiedDiff(
    [
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1,2 @@',
      '+hello',
      '+world',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-bye',
    ].join('\n'),
    current({ 'new.txt': null, 'gone.txt': 'bye\n' }),
  );
  assert.deepEqual(diffs[0], {
    path: 'new.txt',
    before: '',
    after: 'hello\nworld\n',
    isNew: true,
  });
  assert.deepEqual(diffs[1], {
    path: 'gone.txt',
    before: 'bye\n',
    after: '',
    isNew: false,
    isDeleted: true,
  });
  assert.throws(
    () =>
      resolveUnifiedDiff(
        '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+x',
        current({ 'new.txt': 'here\n' }),
      ),
    /already exists/,
  );
  assert.throws(
    () =>
      resolveUnifiedDiff(
        '--- a/gone.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-bye',
        current({ 'gone.txt': 'bye\nextra\n' }),
      ),
    /does not match|leaves content/,
  );
});

test('protected, traversal, absolute, config and rename paths are refused', () => {
  for (const path of [
    '.env',
    '../secret.txt',
    '/etc/passwd',
    'C:/win.txt',
    'ZAP.md',
    'node_modules/x.js',
    'id_rsa',
  ]) {
    assert.throws(
      () => parseUnifiedDiff(`--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n-a\n+b`),
      UnifiedDiffError,
      path,
    );
  }
  assert.throws(
    () => parseUnifiedDiff('--- a/old.txt\n+++ b/new.txt\n@@ -1,1 +1,1 @@\n-a\n+b'),
    /Renames are not supported/,
  );
});

test('malformed patches are rejected with reasons', () => {
  const bad = [
    '',
    'just prose',
    '--- a/x.txt\n@@ -1,1 +1,1 @@\n-a\n+b',
    '--- a/x.txt\n+++ b/x.txt\n@@ nope @@\n-a\n+b',
    '--- a/x.txt\n+++ b/x.txt\n@@ -1,3 +1,3 @@\n a\n-b',
    '--- a/x.txt\n+++ b/x.txt\n@@ -1,1 +1,1 @@\n?wat',
    '--- a/x.txt\n+++ b/x.txt\n@@ -1,1 +1,1 @@\n same',
    '--- a/x.txt\n+++ b/x.txt',
    Array.from(
      { length: 9 },
      (_, i) => `--- a/f${i}.txt\n+++ b/f${i}.txt\n@@ -1,1 +1,1 @@\n-a\n+b`,
    ).join('\n'),
  ];
  for (const patch of bad)
    assert.throws(() => parseUnifiedDiff(patch), UnifiedDiffError, patch.slice(0, 40));
});

test('no-newline markers and CRLF files round-trip', () => {
  const diffs = resolveUnifiedDiff(
    '--- a/x.txt\n+++ b/x.txt\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file',
    current({ 'x.txt': 'old' }),
  );
  assert.equal(diffs[0]!.after, 'new');
  const crlf = resolveUnifiedDiff(
    '--- a/x.txt\n+++ b/x.txt\n@@ -1,2 +1,2 @@\n keep\n-old\n+new',
    current({ 'x.txt': 'keep\r\nold\r\n' }),
  );
  assert.equal(crlf[0]!.after, 'keep\r\nnew\r\n');
});

test('proposal formats: raw diff, fenced diff, JSON patch, whole-file, mixed refused', () => {
  const patch = '--- a/x.txt\n+++ b/x.txt\n@@ -1,1 +1,1 @@\n-a\n+b';
  assert.equal(parseChangeProposal(patch)?.kind, 'unified-diff');
  assert.equal(parseChangeProposal('```diff\n' + patch + '\n```')?.kind, 'unified-diff');
  assert.equal(parseChangeProposal(JSON.stringify({ patch }))?.kind, 'unified-diff');
  assert.equal(parseChangeProposal(JSON.stringify({ patch, diffs: [] })), undefined);
  assert.equal(
    parseChangeProposal(
      JSON.stringify({ diffs: [{ path: 'x.txt', isNew: false, before: 'a', after: 'b' }] }),
    )?.kind,
    'whole-file',
  );
  const action = parseAgentAction(JSON.stringify({ type: 'propose_changes', patch }));
  assert.equal(action?.type, 'propose_patch');
  assert.equal(
    parseAgentAction(
      JSON.stringify({
        type: 'propose_changes',
        patch: '--- a/.env\n+++ b/.env\n@@ -1,1 +1,1 @@\n-a\n+b',
      }),
    ),
    undefined,
  );
});

test('patch diffs flow through hunk review, apply, delete and rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-patch-'));
  try {
    await writeFile(join(root, 'keep.txt'), 'one\ntwo\nthree\n');
    await writeFile(join(root, 'gone.txt'), 'bye\n');
    const diffs = resolveUnifiedDiff(
      [
        '--- a/keep.txt',
        '+++ b/keep.txt',
        '@@ -1,3 +1,3 @@',
        ' one',
        '-two',
        '+TWO',
        ' three',
        '--- a/gone.txt',
        '+++ /dev/null',
        '@@ -1,1 +0,0 @@',
        '-bye',
        '--- /dev/null',
        '+++ b/made.txt',
        '@@ -0,0 +1,1 @@',
        '+fresh',
      ].join('\n'),
      current({ 'keep.txt': 'one\ntwo\nthree\n', 'gone.txt': 'bye\n', 'made.txt': null }),
    );
    const narrowed = narrowReviewedDiffs(diffs, createReviewSelections(diffs));
    assert.equal(narrowed.find((diff) => diff.path === 'gone.txt')?.isDeleted, true);
    const result = await applyFileDiffs(root, narrowed);
    assert.equal(await readFile(join(root, 'keep.txt'), 'utf8'), 'one\nTWO\nthree\n');
    assert.equal(await readFile(join(root, 'made.txt'), 'utf8'), 'fresh\n');
    await assert.rejects(stat(join(root, 'gone.txt')));
    const restored = await rollbackFileDiffs(root, result.backupId);
    assert.deepEqual(restored.sort(), ['gone.txt', 'keep.txt', 'made.txt']);
    assert.equal(await readFile(join(root, 'keep.txt'), 'utf8'), 'one\ntwo\nthree\n');
    assert.equal(await readFile(join(root, 'gone.txt'), 'utf8'), 'bye\n');
    await assert.rejects(stat(join(root, 'made.txt')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a failing later file rolls back an earlier deletion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-patch-'));
  try {
    await writeFile(join(root, 'gone.txt'), 'bye\n');
    await writeFile(join(root, 'other.txt'), 'actual\n');
    await assert.rejects(
      applyFileDiffs(root, [
        { path: 'gone.txt', before: 'bye\n', after: '', isNew: false, isDeleted: true },
        { path: 'other.txt', before: 'stale\n', after: 'new\n', isNew: false },
      ]),
      /changed since/,
    );
    assert.equal(await readFile(join(root, 'gone.txt'), 'utf8'), 'bye\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
