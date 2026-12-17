import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildCommitSuggestionPrompt,
  cleanSuggestedMessage,
  suggestCommitMessage,
} from '../src/commitMessage.js';
import {
  commitGit,
  readGitStatus,
  stageGitPaths,
  unstageGitPaths,
  validateGitWritePath,
} from '../src/git.js';

function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function makeRepo(): Promise<{ root: string; run: (args: string[]) => string }> {
  const root = await mkdtemp(join(tmpdir(), 'zap-git-write-'));
  const run = (args: string[]): string =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  run(['init']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Zap Test']);
  run(['config', 'commit.gpgsign', 'false']);
  await writeFile(join(root, '.gitignore'), 'ignored.log\n');
  await writeFile(join(root, 'tracked.ts'), 'export const value = 1;\n');
  run(['add', '.']);
  run(['commit', '-m', 'initial']);
  return { root, run };
}

test('git write paths are confined to the workspace', () => {
  assert.equal(validateGitWritePath('src/a.ts'), 'src/a.ts');
  assert.equal(validateGitWritePath('src\\a.ts'), 'src/a.ts');
  assert.equal(validateGitWritePath('./a.ts'), 'a.ts');
  for (const bad of ['', '../a.ts', 'a/../../b', '/etc/passwd', 'C:\\x', 'a//b'])
    assert.equal(validateGitWritePath(bad), undefined, bad);
});

test('commit message suggestion helpers are pure and bounded', () => {
  assert.equal(suggestCommitMessage([]), '');
  assert.equal(suggestCommitMessage([{ path: 'a.ts', status: 'modified' }]), 'Update a.ts');
  assert.equal(
    suggestCommitMessage([
      { path: 'a.ts', status: 'added' },
      { path: 'b.ts', status: 'modified' },
      { path: 'c.ts', status: 'deleted' },
    ]),
    'Add a.ts and 2 more files',
  );
  const prompt = buildCommitSuggestionPrompt([{ path: 'a.ts', status: 'modified' }]);
  assert.match(prompt, /modified: a\.ts/);
  assert.equal(cleanSuggestedMessage('"Fix the thing."\nextra'), 'Fix the thing');
  assert.equal(cleanSuggestedMessage('  \n'), '');
  assert.ok(cleanSuggestedMessage('x'.repeat(100)).length <= 72);
});

test('stage, unstage and confirmed commit flow in a real repository', async (t) => {
  if (!gitAvailable()) return t.skip('git is not installed');
  const { root, run } = await makeRepo();
  await writeFile(join(root, 'tracked.ts'), 'export const value = 2;\n');
  await writeFile(join(root, 'fresh.ts'), 'export const fresh = true;\n');
  await writeFile(join(root, 'ignored.log'), 'noise\n');

  let status = await stageGitPaths(root, ['tracked.ts', 'fresh.ts']);
  assert.deepEqual(
    status.entries
      .filter((entry) => entry.staged)
      .map((entry) => entry.path)
      .sort(),
    ['fresh.ts', 'tracked.ts'],
  );

  status = await unstageGitPaths(root, ['fresh.ts']);
  assert.deepEqual(
    status.entries.filter((entry) => entry.staged).map((entry) => entry.path),
    ['tracked.ts'],
  );

  // Confirmation must match the staged set exactly.
  await assert.rejects(
    commitGit(root, 'Update value', ['fresh.ts', 'tracked.ts']),
    /changed since/,
  );
  await assert.rejects(commitGit(root, '   ', ['tracked.ts']), /empty/);

  const result = await commitGit(root, 'Update value to 2', ['tracked.ts']);
  assert.match(result.commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(result.files, ['tracked.ts']);
  assert.equal(run(['log', '-1', '--format=%s']).trim(), 'Update value to 2');
  assert.equal(run(['show', 'HEAD:tracked.ts']), 'export const value = 2;\n');

  // Nothing staged now (fresh.ts is still untracked).
  await assert.rejects(commitGit(root, 'Again', []), /Nothing is staged/);
  // Ignored and unknown paths are never force-added.
  await assert.rejects(stageGitPaths(root, ['ignored.log']), /not a changed file/);
  await assert.rejects(stageGitPaths(root, ['nope.ts']), /not a changed file/);
  await assert.rejects(stageGitPaths(root, ['../outside.ts']), /outside the workspace/);
});

test('protected files cannot be staged, and staged protected files block commit', async (t) => {
  if (!gitAvailable()) return t.skip('git is not installed');
  const { root, run } = await makeRepo();
  await writeFile(join(root, '.env'), 'SECRET=1\n');
  await writeFile(join(root, 'tracked.ts'), 'export const value = 2;\n');

  const status = await readGitStatus(root);
  const env = status.entries.find((entry) => entry.path === '.env');
  assert.equal(env?.protected, true);
  assert.equal(env?.staged, false);

  await assert.rejects(stageGitPaths(root, ['.env']), /protected/);

  // Staged outside Zap: commit refuses, unstage (safe direction) works.
  run(['add', '-f', '.env', 'tracked.ts']);
  await assert.rejects(commitGit(root, 'Oops', ['.env', 'tracked.ts']), /protected/);
  const after = await unstageGitPaths(root, ['.env']);
  assert.equal(after.entries.find((entry) => entry.path === '.env')?.staged, false);

  const result = await commitGit(root, 'Update value', ['tracked.ts']);
  assert.deepEqual(result.files, ['tracked.ts']);
});
