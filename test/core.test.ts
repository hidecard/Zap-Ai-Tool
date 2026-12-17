import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelManager } from '../src/modelManager.js';
import { describeModel, discoverModels } from '../src/modelDiscovery.js';
import { isPathInsideWorkspace, validateToolCall } from '../src/permissions.js';
import { createTask, transitionTask } from '../src/taskRunner.js';
import { readWorkspaceFile, readWorkspaceFileIfExists, runApprovedTerminal } from '../src/tools.js';
import { buildWorkspaceContext } from '../src/workspace.js';
import { applyFileDiffs, rollbackFileDiffs } from '../src/patches.js';
import { createFileReviews, selectReviewedDiffs } from '../src/review.js';
import { LlamaServerRuntime } from '../src/llamaRuntime.js';
import { parseFileDiffProposal, parseFileDiffProposals } from '../src/diffProposal.js';
import { resolveModelsDirectory } from '../src/appPaths.js';
import { loadSettings, saveSettings } from '../src/settings.js';

test('stores packaged models in user data, not the protected install directory', () => {
  assert.equal(
    resolveModelsDirectory({
      isPackaged: true,
      projectDirectory: 'C:\\Program Files\\Zap Ai Tool',
      userDataDirectory: 'C:\\Users\\Alice\\AppData\\Roaming\\zap-ai-tool',
    }),
    join('C:\\Users\\Alice\\AppData\\Roaming\\zap-ai-tool', 'Models'),
  );
  assert.equal(
    resolveModelsDirectory({
      isPackaged: false,
      projectDirectory: '/workspace/zap',
      userDataDirectory: '/home/alice/.config/zap-ai-tool',
    }),
    join('/workspace/zap', 'Models'),
  );
});

test('discovers and sorts GGUF models while ignoring other files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-models-'));
  await writeFile(join(root, 'Qwen.gguf'), 'model');
  await writeFile(join(root, 'Llama.gguf'), 'model');
  await writeFile(join(root, 'notes.txt'), 'ignore');
  const models = await discoverModels(root);
  assert.deepEqual(
    models.map((model) => model.name),
    ['Llama', 'Qwen'],
  );
  assert.equal(models[0]?.format, 'gguf');
});

test('describes a GGUF model from an arbitrary folder', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-external-model-'));
  const downloads = join(root, 'Downloads');
  const modelPath = join(downloads, 'Qwen.gguf');
  await mkdir(downloads);
  await writeFile(modelPath, 'model');
  const model = await describeModel(modelPath);
  assert.equal(model.name, 'Qwen');
  assert.equal(model.path, modelPath);
  assert.match(model.id, /^external:/);
  await assert.rejects(() => describeModel(join(root, 'notes.txt')), /Only GGUF/);
});

test('persists user settings and applies runtime defaults for new installs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-settings-'));
  const settingsPath = join(root, 'config', 'settings.json');
  const defaults = { modelsDirectory: join(root, 'Models'), maxContextFiles: 2000 };
  assert.deepEqual(await loadSettings(settingsPath, defaults), defaults);
  const settings = {
    ...defaults,
    workspaceDirectory: join(root, 'project'),
    maxContextFiles: 750,
  };
  await saveSettings(settingsPath, settings);
  assert.deepEqual(await loadSettings(settingsPath, defaults), settings);
  await writeFile(
    settingsPath,
    JSON.stringify({ modelsDirectory: '', workspaceDirectory: 12, maxContextFiles: 50_000 }),
  );
  assert.deepEqual(await loadSettings(settingsPath, defaults), {
    ...defaults,
    maxContextFiles: 10_000,
  });
});

test('builds an ignore-aware workspace context', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-workspace-'));
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'node_modules'));
  await mkdir(join(root, '.aws'));
  await writeFile(join(root, 'src', 'main.ts'), 'export const answer = 42;');
  await writeFile(join(root, '.env'), 'SECRET=do-not-index');
  await writeFile(join(root, '.npmrc'), '//registry.example/:_authToken=do-not-index');
  await writeFile(
    join(root, '.aws', 'credentials'),
    '[default]\naws_secret_access_key=do-not-index',
  );
  await writeFile(join(root, 'server.pem'), 'private key material');
  await writeFile(join(root, 'node_modules', 'ignored.js'), 'ignored');
  const context = await buildWorkspaceContext(root, { instructions: 'Use strict TypeScript.' });
  assert.deepEqual(
    context.files.map((file) => file.relativePath),
    ['src', 'src/main.ts'],
  );
  assert.equal(context.instructions, 'Use strict TypeScript.');
  assert.ok(context.estimatedTokens > 0);
});

test('loads project instructions and configurable ignore patterns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-config-'));
  await mkdir(join(root, 'notes'));
  await writeFile(join(root, 'ZAP.md'), 'Prefer small safe changes.');
  await writeFile(join(root, '.zapignore'), 'notes\nlocal.txt\n');
  await writeFile(join(root, 'notes', 'private.md'), 'ignore');
  await writeFile(join(root, 'local.txt'), 'ignore');
  await writeFile(join(root, 'main.ts'), 'export {};');
  const { loadWorkspaceOptions } = await import('../src/workspace.js');
  const context = await buildWorkspaceContext(root, await loadWorkspaceOptions(root));
  assert.equal(context.instructions, 'Prefer small safe changes.');
  assert.deepEqual(
    context.files.map((file) => file.relativePath),
    ['.zapignore', 'ZAP.md', 'main.ts'],
  );
});

test('applies diffs with a backup and restores them on rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-patches-'));
  const file = join(root, 'app.ts');
  await writeFile(file, 'const value = 1;\n');
  const result = await applyFileDiffs(
    root,
    [{ path: 'app.ts', before: 'const value = 1;\n', after: 'const value = 2;\n' }],
    'test-backup',
  );
  assert.equal(await readFile(file, 'utf8'), 'const value = 2;\n');
  assert.deepEqual(result.changedFiles, ['app.ts']);
  await rollbackFileDiffs(root, result.backupId);
  assert.equal(await readFile(file, 'utf8'), 'const value = 1;\n');
});

test('creates new files in a multi-file patch and removes them on rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-new-file-'));
  await writeFile(join(root, 'src.ts'), 'old source');
  const result = await applyFileDiffs(root, [
    { path: 'src.ts', before: 'old source', after: 'new source', isNew: false },
    { path: 'test/src.test.ts', before: '', after: 'test source', isNew: true },
  ]);
  assert.equal(await readFile(join(root, 'src.ts'), 'utf8'), 'new source');
  assert.equal(await readFile(join(root, 'test/src.test.ts'), 'utf8'), 'test source');
  assert.deepEqual(result.changedFiles, ['src.ts', 'test/src.test.ts']);
  await rollbackFileDiffs(root, result.backupId);
  assert.equal(await readFile(join(root, 'src.ts'), 'utf8'), 'old source');
  await assert.rejects(() => readFile(join(root, 'test/src.test.ts'), 'utf8'));
});

test('distinguishes new files from empty existing files during patch preflight', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-empty-file-'));
  await writeFile(join(root, 'empty.ts'), '');
  await assert.rejects(
    () => applyFileDiffs(root, [{ path: 'empty.ts', before: '', after: 'created', isNew: true }]),
    /must not already exist/,
  );
  const result = await applyFileDiffs(root, [
    { path: 'empty.ts', before: '', after: 'updated', isNew: false },
  ]);
  assert.equal(await readFile(join(root, 'empty.ts'), 'utf8'), 'updated');
  await rollbackFileDiffs(root, result.backupId);
  assert.equal(await readFile(join(root, 'empty.ts'), 'utf8'), '');
});

test('refuses to reuse a backup identifier and preserves the original rollback point', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-backup-id-'));
  await writeFile(join(root, 'file.txt'), 'original');
  const first = await applyFileDiffs(
    root,
    [{ path: 'file.txt', before: 'original', after: 'first change' }],
    'stable-backup-id',
  );
  await assert.rejects(
    () =>
      applyFileDiffs(
        root,
        [{ path: 'file.txt', before: 'first change', after: 'second change' }],
        'stable-backup-id',
      ),
    /EEXIST/,
  );
  assert.equal(await readFile(join(root, 'file.txt'), 'utf8'), 'first change');
  await rollbackFileDiffs(root, first.backupId);
  assert.equal(await readFile(join(root, 'file.txt'), 'utf8'), 'original');
});

test('blocks a stale patch when the current file differs from the draft', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-conflict-'));
  const file = join(root, 'app.ts');
  await writeFile(file, 'const value = 3;\n');
  await assert.rejects(
    () =>
      applyFileDiffs(root, [
        { path: 'app.ts', before: 'const value = 1;\n', after: 'const value = 2;\n' },
      ]),
    /Patch conflict/,
  );
  assert.equal(await readFile(file, 'utf8'), 'const value = 3;\n');
});

test('rolls back every file if a later patch fails preflight', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-atomic-'));
  await writeFile(join(root, 'first.txt'), 'one');
  await writeFile(join(root, 'second.txt'), 'changed');
  await assert.rejects(
    () =>
      applyFileDiffs(root, [
        { path: 'first.txt', before: 'one', after: 'updated' },
        { path: 'second.txt', before: 'original', after: 'updated' },
      ]),
    /Patch conflict/,
  );
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'one');
});

test('rejects symlink patch targets and supports hunk review selection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-review-'));
  const outside = await mkdtemp(join(tmpdir(), 'zap-outside-'));
  await writeFile(join(outside, 'secret.txt'), 'secret');
  await symlink(join(outside, 'secret.txt'), join(root, 'linked.txt'));
  await assert.rejects(
    () => applyFileDiffs(root, [{ path: 'linked.txt', before: 'secret', after: 'leak' }]),
    /Symlink/,
  );
  await symlink(
    outside,
    join(root, 'linked-dir'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await assert.rejects(
    () =>
      applyFileDiffs(root, [{ path: 'linked-dir/new.txt', before: '', after: 'outside write' }]),
    /Symlink parent/,
  );
  const unsafeRoot = await mkdtemp(join(tmpdir(), 'zap-unsafe-backups-'));
  await symlink(
    outside,
    join(unsafeRoot, '.zap-backups'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await assert.rejects(
    () => applyFileDiffs(unsafeRoot, [{ path: 'safe.txt', before: '', after: 'new' }]),
    /backup path/,
  );
  await assert.rejects(
    () => applyFileDiffs(root, [{ path: 'safe.txt', before: '', after: 'new' }], '../outside'),
    /Invalid backup identifier/,
  );
  const reviews = createFileReviews([{ path: 'app.ts', before: 'a\nb\nc', after: 'a\nB\nc\nd' }]);
  assert.equal(reviews[0]?.hunks.length, 1);
  assert.deepEqual(selectReviewedDiffs(reviews, [{ path: 'app.ts', selected: false }]), []);
});

test('keeps file access inside the selected workspace', () => {
  assert.equal(isPathInsideWorkspace('/tmp/project', '/tmp/project/src/index.ts'), true);
  assert.equal(isPathInsideWorkspace('/tmp/project', '/tmp/project/../secrets.txt'), false);
  const blocked = validateToolCall(
    {
      id: '1',
      name: 'terminal.run',
      risk: 'mutating',
      summary: 'Remove files',
      command: 'rm -rf .',
      status: 'proposed',
    },
    '/tmp/project',
  );
  assert.equal(blocked.allowed, false);
  const read = validateToolCall(
    {
      id: '2',
      name: 'file.read',
      risk: 'read-only',
      summary: 'Read source',
      command: '/tmp/project/src/index.ts',
      status: 'proposed',
    },
    '/tmp/project',
  );
  assert.equal(read.allowed, true);
});

test('parses only strict file diff proposals from model output', () => {
  assert.deepEqual(
    parseFileDiffProposal('```json\n{"path":"app.ts","before":"old","after":"new"}\n```', 'app.ts'),
    { path: 'app.ts', before: 'old', after: 'new' },
  );
  assert.equal(
    parseFileDiffProposal('{"path":"other.ts","before":"old","after":"new"}', 'app.ts'),
    undefined,
  );
  assert.equal(parseFileDiffProposal('I changed the file for you.', 'app.ts'), undefined);
});

test('parses bounded multi-file proposals and rejects unsafe targets', () => {
  assert.deepEqual(
    parseFileDiffProposals(
      JSON.stringify({
        diffs: [
          { path: 'src/app.ts', isNew: false, before: 'old', after: 'new' },
          { path: 'test/app.test.ts', isNew: true, before: '', after: 'new test' },
        ],
      }),
    ),
    [
      { path: 'src/app.ts', isNew: false, before: 'old', after: 'new' },
      { path: 'test/app.test.ts', isNew: true, before: '', after: 'new test' },
    ],
  );
  assert.equal(
    parseFileDiffProposals('{"diffs":[{"path":"../secret","before":"","after":"x"}]}'),
    undefined,
  );
  assert.equal(
    parseFileDiffProposals(
      '{"diffs":[{"path":"App.ts","before":"a","after":"b"},{"path":"app.ts","before":"c","after":"d"}]}',
    ),
    undefined,
  );
  assert.equal(
    parseFileDiffProposals('{"diffs":[{"path":".env","before":"","after":"secret"}]}'),
    undefined,
  );
  assert.equal(
    parseFileDiffProposals(
      '{"diffs":[{"path":".aws/credentials","isNew":false,"before":"a","after":"b"}]}',
    ),
    undefined,
  );
  assert.equal(
    parseFileDiffProposals(
      '{"diffs":[{"path":"server.pem","isNew":false,"before":"a","after":"b"}]}',
    ),
    undefined,
  );
  assert.equal(
    parseFileDiffProposals('{"diffs":[{"path":"new.ts","before":"","after":"new"}]}'),
    undefined,
  );
  assert.equal(
    parseFileDiffProposals(
      JSON.stringify({
        diffs: Array.from({ length: 9 }, (_, index) => ({
          path: `f${index}.txt`,
          isNew: true,
          before: '',
          after: 'x',
        })),
      }),
    ),
    undefined,
  );
});

test('switches models safely and reports runtime health', async () => {
  const events: string[] = [];
  const runtime = {
    async load(model: { name: string }) {
      events.push(`load:${model.name}`);
    },
    async unload() {
      events.push('unload');
    },
    async healthCheck() {
      return { healthy: true, message: 'ready' };
    },
  };
  const manager = new ModelManager(runtime);
  const models = [
    {
      id: 'one.gguf',
      name: 'One',
      path: '/models/one.gguf',
      format: 'gguf' as const,
      sizeBytes: 1,
      modifiedAt: '',
    },
    {
      id: 'two.gguf',
      name: 'Two',
      path: '/models/two.gguf',
      format: 'gguf' as const,
      sizeBytes: 1,
      modifiedAt: '',
    },
  ];
  manager.setAvailable(models);
  await manager.select('one.gguf');
  await manager.select('two.gguf');
  assert.deepEqual(events, ['load:One', 'unload', 'load:Two']);
  assert.equal(manager.getState().loadedId, 'two.gguf');
});

test('reads workspace files and runs only approved terminal calls', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-tools-'));
  const file = join(root, 'hello.txt');
  await writeFile(file, 'hello');
  assert.equal(await readWorkspaceFile(root, file), 'hello');
  assert.equal(await readWorkspaceFile(root, 'hello.txt'), 'hello');
  assert.equal(await readWorkspaceFileIfExists(root, 'hello.txt'), 'hello');
  assert.equal(await readWorkspaceFileIfExists(root, 'new-file.txt'), null);
  await assert.rejects(() => readWorkspaceFile(root, '.npmrc'));
  await assert.rejects(() => readWorkspaceFile(root, '.aws/credentials'));
  await assert.rejects(() => readWorkspaceFile(root, 'server.pem'));
  await assert.rejects(() => readWorkspaceFile(root, join(root, '..', 'secret.txt')));
  if (process.platform !== 'win32') {
    const outside = join(await mkdtemp(join(tmpdir(), 'zap-outside-')), 'secret.txt');
    await writeFile(outside, 'secret');
    await symlink(outside, join(root, 'linked-secret.txt'));
    await assert.rejects(() => readWorkspaceFile(root, 'linked-secret.txt'));
  }
  const result = await runApprovedTerminal(root, {
    id: 'terminal-1',
    name: 'terminal.run',
    risk: 'read-only',
    summary: 'Print working directory',
    command: process.platform === 'win32' ? 'echo ready' : 'printf ready',
    status: 'proposed',
  });
  assert.equal(result.stdout.trim(), 'ready');
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);
});

test('connects to a llama-server-compatible runtime process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-llama-runtime-'));
  const fakeNode = join(root, 'fake-llama-server.mjs');
  await writeFile(
    fakeNode,
    `import http from 'node:http';
const server = http.createServer((request, response) => {
  if (request.url === '/health') { response.writeHead(200, {'content-type': 'application/json'}); response.end('{"status":"ok"}'); return; }
  if (request.url === '/v1/chat/completions') { response.setHeader('content-type', 'application/json'); let body = ''; request.on('data', chunk => body += chunk); request.on('end', () => { const parsed = JSON.parse(body); if (parsed.messages?.[0]?.content !== 'hello') { response.writeHead(400); response.end('bad messages'); return; } response.end(JSON.stringify({choices: [{message: {content: ' fake completion'}}], usage: {completion_tokens: 2}, timings: {predicted_ms: 1}})); }); return; }
  response.writeHead(404); response.end();
});
const portIndex = process.argv.indexOf('--port');
server.listen(Number(process.argv[portIndex + 1]), '127.0.0.1');
`,
  );
  const port = 18_090 + Math.floor(Math.random() * 100);
  const runtime = new LlamaServerRuntime({
    executablePath: 'fake-llama-server',
    spawnProcess: (_command, args) =>
      spawn(process.execPath, [fakeNode, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    port,
    startupTimeoutMs: 2_000,
  });
  await runtime.load({
    id: 'fixture.gguf',
    name: 'Fixture',
    path: join(root, 'fixture.gguf'),
    format: 'gguf',
    sizeBytes: 1,
    modifiedAt: '',
  });
  assert.deepEqual(await runtime.healthCheck(), {
    healthy: true,
    message: 'llama-server is ready.',
  });
  assert.equal((await runtime.complete('hello')).content, ' fake completion');
  await runtime.unload();
});

test('serializes concurrent model selections and leaves the newest model ready', async () => {
  const events: string[] = [];
  const runtime = {
    async load(model: { name: string }) {
      events.push(`load:${model.name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
    async unload() {
      events.push('unload');
    },
    async healthCheck() {
      return { healthy: true, message: 'ready' };
    },
  };
  const manager = new ModelManager(runtime);
  const models = ['one', 'two'].map((name) => ({
    id: `${name}.gguf`,
    name,
    path: `/models/${name}.gguf`,
    format: 'gguf' as const,
    sizeBytes: 1,
    modifiedAt: '',
  }));
  manager.setAvailable(models);
  await Promise.all([manager.select('one.gguf'), manager.select('two.gguf')]);
  assert.deepEqual(events, ['load:one', 'unload', 'load:two']);
  assert.equal(manager.getState().loadedId, 'two.gguf');
});

test('reports terminal cancellation and timeout instead of hanging', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-cancel-'));
  const waitCommand = process.platform === 'win32' ? 'ping -n 3 127.0.0.1 > nul' : 'sleep 1';
  const controller = new AbortController();
  const cancelled = runApprovedTerminal(
    root,
    {
      id: 'terminal-cancel',
      name: 'terminal.run',
      risk: 'read-only',
      summary: 'sleep',
      command: waitCommand,
      status: 'proposed',
    },
    { signal: controller.signal, timeoutMs: 5_000 },
  );
  controller.abort();
  assert.equal((await cancelled).cancelled, true);
  const timedOut = await runApprovedTerminal(
    root,
    {
      id: 'terminal-timeout',
      name: 'terminal.run',
      risk: 'read-only',
      summary: 'sleep',
      command: waitCommand,
      status: 'proposed',
    },
    { timeoutMs: 10 },
  );
  assert.equal(timedOut.timedOut, true);
});

test('enforces bounded autonomous task transitions', () => {
  let task = createTask('task-1', 'Inspect the project');
  task = transitionTask(task, 'inspect');
  task = transitionTask(task, 'draft');
  task = transitionTask(task, 'validate');
  task = transitionTask(task, 'revise');
  assert.equal(task.attempts, 1);
  assert.throws(() => transitionTask(task, 'complete'));
});
