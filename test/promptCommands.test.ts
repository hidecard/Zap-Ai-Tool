import assert from 'node:assert/strict';
import test from 'node:test';
import {
  expandPrompt,
  extractMentions,
  filterSlashCommands,
  fuzzyFilterFiles,
  mentionedPaths,
  parseSlashCommand,
  removeMention,
  validateMentions,
} from '../src/promptCommands.js';
import { buildRepoIndex, selectContext } from '../src/repoMap.js';

test('extracts @mentions, quoted paths with spaces, and ignores email-like text', () => {
  const prompt =
    'check @src/auth.ts and @"docs/my notes.md" plus mail me@example.com, also @src/auth.ts again.';
  assert.deepEqual(mentionedPaths(prompt), ['src/auth.ts', 'docs/my notes.md']);
  const tokens = extractMentions(prompt);
  assert.equal(tokens[1]?.raw, '@"docs/my notes.md"');
  assert.equal(removeMention(prompt, 'src/auth.ts').includes('@src/auth.ts'), false);
});

test('mention validation rejects protected, config, binary, and missing paths with reasons', () => {
  const result = validateMentions(
    [
      'src/auth.ts',
      '.env',
      'config/credentials.json',
      'ZAP.md',
      'logo.png',
      'src/missing.ts',
      '../outside.ts',
    ],
    ['src/auth.ts', 'logo.png'],
  );
  assert.deepEqual(result.accepted, ['src/auth.ts']);
  assert.equal(result.rejected.length, 6);
  assert.match(result.rejected.find((entry) => entry.path === '.env')?.reason ?? '', /Protected/);
  assert.match(
    result.rejected.find((entry) => entry.path === 'src/missing.ts')?.reason ?? '',
    /Not found/,
  );
});

test('fuzzy file filter ranks basename matches and hides protected files', () => {
  const paths = ['src/auth/login.ts', 'src/billing/auth-report.ts', '.env', 'README.md'];
  assert.deepEqual(fuzzyFilterFiles('auth', paths), [
    'src/billing/auth-report.ts',
    'src/auth/login.ts',
  ]);
  assert.equal(fuzzyFilterFiles('', paths).includes('.env'), false);
  assert.deepEqual(fuzzyFilterFiles('lgn', paths), ['src/auth/login.ts']);
});

test('slash commands parse at prompt start and expand to templates', () => {
  const parsed = parseSlashCommand('/fix @src/auth.ts token refresh loops');
  assert.equal(parsed.command?.name, 'fix');
  assert.equal(parsed.rest, '@src/auth.ts token refresh loops');

  const expanded = expandPrompt('/test', 'src/auth.ts');
  assert.match(expanded.text, /Add tests for the selected file \(src\/auth\.ts\)/);

  const withMention = expandPrompt('/explain @src/auth.ts', 'src/app.ts');
  assert.deepEqual(withMention.mentions, ['src/auth.ts']);
  assert.match(withMention.text, /Focus on: @src\/auth\.ts/);

  assert.equal(parseSlashCommand('please /fix this').command, undefined);
  assert.deepEqual(
    filterSlashCommands('/e').map((command) => command.name),
    ['explain'],
  );
});

test('unknown slash command is reported, not expanded', () => {
  const expanded = expandPrompt('/deploy now');
  assert.equal(expanded.unknownCommand, 'deploy');
  assert.equal(expanded.command, undefined);
  assert.equal(expanded.text, '/deploy now');
});

test('mentioned files are force-included after selected, deduped, and budget-counted', () => {
  const index = buildRepoIndex([
    { path: 'src/app.ts', content: 'export const app = 1;', sizeBytes: 400 },
    { path: 'src/auth.ts', content: 'export function refreshToken() {}', sizeBytes: 12_000 },
    { path: 'src/billing.ts', content: 'export function invoiceTotal() {}', sizeBytes: 12_000 },
    { path: 'src/unrelated.ts', content: 'export const other = 2;', sizeBytes: 400 },
  ]);
  // Prompt terms match billing, but the mention must win the budget first.
  const selection = selectContext(index, 'invoice total @src/auth.ts @src/app.ts', {
    selectedPath: 'src/app.ts',
    mentionedPaths: ['src/auth.ts', 'src/app.ts', 'src/auth.ts'],
    tokenBudget: 3_000,
  });
  assert.deepEqual(
    selection.files.map((file) => file.path),
    ['src/app.ts', 'src/auth.ts'],
  );
  assert.equal(selection.files[1]?.mentioned, true);
  assert.equal(selection.files[1]?.reason, 'mentioned with @');
  assert.deepEqual(selection.rejectedMentions, []);
});

test('protected and unindexed mentions are rejected in context selection', () => {
  const index = buildRepoIndex([
    { path: 'src/app.ts', content: 'export const app = 1;', sizeBytes: 400 },
  ]);
  const selection = selectContext(index, 'look at @.env and @src/nope.ts', {
    mentionedPaths: ['.env', 'src/nope.ts', 'image.png'],
  });
  // Only the indexed file may appear; refused mentions never enter context.
  assert.deepEqual(
    selection.files.map((file) => file.path).filter((path) => path !== 'src/app.ts'),
    [],
  );
  assert.equal(selection.rejectedMentions.length, 3);
  assert.match(selection.rejectedMentions[0]?.reason ?? '', /Protected/);
});
