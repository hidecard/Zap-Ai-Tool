import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildRepoIndex,
  extractSymbols,
  formatRepoMap,
  queryTerms,
  selectContext,
  tokenize,
} from '../src/repoMap.js';
import { getRepoIndex, invalidateRepoIndex } from '../src/repoIndex.js';
import type { WorkspaceFile } from '../src/domain.js';

test('tokenizes camelCase, snake_case, and paths; query drops stop words', () => {
  assert.deepEqual(tokenize('parseAuthToken'), ['parse', 'auth', 'token']);
  assert.deepEqual(tokenize('src/auth_token-service.ts'), [
    'src',
    'auth',
    'token',
    'service',
    'ts',
  ]);
  assert.deepEqual(queryTerms('Please fix the auth token refresh'), ['auth', 'token', 'refresh']);
});

test('extracts TypeScript symbols and imports', () => {
  const { language, symbols, imports } = extractSymbols(
    'src/auth.ts',
    [
      "import { hashPassword } from './crypto.js';",
      "const legacy = require('./legacy');",
      'export interface Session { id: string }',
      'export type TokenPair = { access: string };',
      'export async function refreshAuthToken(session: Session) { return session; }',
      'export const MAX_RETRIES = 3;',
      'export const loginUser = async (name: string) => name;',
      'export class AuthService {',
      '  async verifyToken(token: string): Promise<boolean> { return token.length > 0; }',
      '}',
    ].join('\n'),
  );
  assert.equal(language, 'TypeScript');
  assert.deepEqual(imports, ['./crypto.js', './legacy']);
  const byName = new Map(symbols.map((symbol) => [symbol.name, symbol]));
  assert.equal(byName.get('Session')?.kind, 'interface');
  assert.equal(byName.get('TokenPair')?.kind, 'type');
  assert.equal(byName.get('refreshAuthToken')?.kind, 'function');
  assert.equal(byName.get('refreshAuthToken')?.exported, true);
  assert.equal(byName.get('MAX_RETRIES')?.kind, 'constant');
  assert.equal(byName.get('loginUser')?.kind, 'function');
  assert.equal(byName.get('AuthService')?.kind, 'class');
  assert.equal(byName.get('verifyToken')?.kind, 'method');
  assert.equal(byName.get('verifyToken')?.line, 9);
});

test('extracts symbols across Python, Go, Rust, Java, C++, PHP, and Ruby', () => {
  const cases: Array<[string, string, string, string]> = [
    [
      'app/auth.py',
      'from .crypto import hash_password\n\nclass AuthService:\n    def verify_token(self, token):\n        return True\n\ndef login_user(name):\n    return name\n',
      'AuthService',
      'class',
    ],
    [
      'internal/auth.go',
      'package auth\n\nimport "fmt"\n\ntype Service struct{}\n\nfunc (s *Service) VerifyToken(token string) bool { return true }\n\nfunc LoginUser(name string) {}\n',
      'VerifyToken',
      'method',
    ],
    [
      'src/auth.rs',
      'use std::collections::HashMap;\n\npub struct AuthService;\n\npub fn verify_token(token: &str) -> bool { true }\n',
      'verify_token',
      'function',
    ],
    [
      'src/AuthService.java',
      'import java.util.List;\n\npublic class AuthService {\n  public boolean verifyToken(String token) {\n    return true;\n  }\n}\n',
      'verifyToken',
      'method',
    ],
    [
      'src/auth.cpp',
      '#include "auth.h"\n\nclass AuthService {\n};\n\nbool verifyToken(const char* token) {\n  return true;\n}\n',
      'verifyToken',
      'function',
    ],
    [
      'src/AuthService.php',
      '<?php\nuse App\\Crypto\\Hasher;\n\nclass AuthService {\n  public function verifyToken($token) { return true; }\n}\n\nfunction login_user($name) {}\n',
      'verifyToken',
      'method',
    ],
    [
      'lib/auth_service.rb',
      "require_relative 'crypto'\n\nclass AuthService\n  def verify_token(token)\n    true\n  end\nend\n",
      'verify_token',
      'method',
    ],
  ];
  for (const [path, content, expectedName, expectedKind] of cases) {
    const { symbols, imports } = extractSymbols(path, content);
    const found = symbols.find((symbol) => symbol.name === expectedName);
    assert.equal(found?.kind, expectedKind, `${path}: ${JSON.stringify(symbols)}`);
    assert.ok(imports.length > 0, `${path} imports`);
  }
  const python = extractSymbols('app/auth.py', 'def login_user(name):\n    return name\n');
  assert.equal(python.symbols[0]?.kind, 'function');
});

const fixtureFiles = [
  {
    path: 'src/auth/session.ts',
    content:
      "import { verifyToken } from './token.js';\n\nexport function refreshAuthToken(session: string) {\n  return verifyToken(session);\n}\n",
  },
  {
    path: 'src/auth/token.ts',
    content:
      'export function verifyToken(token: string): boolean {\n  return token.startsWith("auth-");\n}\n\nexport function signAuthToken(userId: string) {\n  return `auth-${userId}`;\n}\n',
  },
  {
    path: 'src/billing/invoice.ts',
    content:
      'export function createInvoice(customer: string, total: number) {\n  return { customer, total };\n}\n',
  },
  {
    path: 'src/ui/button.tsx',
    content: 'export function Button(label: string) {\n  return label;\n}\n',
  },
  {
    path: 'test/session.test.ts',
    content:
      "import { refreshAuthToken } from '../src/auth/session.js';\n\n// refreshAuthToken keeps the auth session alive\n",
  },
];

test('BM25 ranking picks auth files for an auth prompt, selected file first', () => {
  const index = buildRepoIndex(fixtureFiles);
  const selection = selectContext(index, 'fix the auth token refresh', {
    selectedPath: 'src/ui/button.tsx',
  });
  assert.equal(selection.files[0]?.path, 'src/ui/button.tsx');
  assert.equal(selection.files[0]?.reason, 'selected file');
  const related = selection.files.slice(1).map((file) => file.path);
  assert.ok(related.includes('src/auth/session.ts'), related.join(','));
  assert.ok(related.includes('src/auth/token.ts'), related.join(','));
  assert.ok(!related.includes('src/billing/invoice.ts'), related.join(','));
  const session = selection.files.find((file) => file.path === 'src/auth/session.ts');
  assert.ok(session && session.score > 0);
  assert.ok(session.matchedTerms.includes('auth'));
  assert.ok(session.matchedSymbols.includes('refreshAuthToken'));
  assert.match(selection.repoMap, /refreshAuthToken \(function, line \d+\)/);
});

test('import graph and test intent boost related files', () => {
  const index = buildRepoIndex(fixtureFiles);
  const selection = selectContext(index, 'add tests for this module', {
    selectedPath: 'src/auth/session.ts',
  });
  const paths = selection.files.map((file) => file.path);
  assert.ok(paths.includes('test/session.test.ts'), paths.join(','));
  assert.ok(paths.includes('src/auth/token.ts'), paths.join(','));
  const token = selection.files.find((file) => file.path === 'src/auth/token.ts');
  assert.match(token?.reason ?? '', /imported by src\/auth\/session\.ts/);
});

test('protected and binary paths are never indexed', () => {
  const index = buildRepoIndex([
    { path: '.env', content: 'AUTH_TOKEN=secret-value' },
    { path: 'config/credentials.json', content: '{"auth": "secret"}' },
    { path: 'node_modules/pkg/index.js', content: 'export function auth() {}' },
    { path: 'dist/bundle.js', content: 'auth token refresh' },
    { path: 'assets/logo.png', content: 'auth' },
    { path: 'ZAP.md', content: 'auth instructions' },
    { path: 'src/auth.ts', content: 'export function auth() {}' },
  ]);
  assert.deepEqual(
    index.files.map((file) => file.path),
    ['src/auth.ts'],
  );
});

test('selection honours exclusions, file cap, and token budget', () => {
  const index = buildRepoIndex([
    { path: 'src/main.ts', content: 'export function main() {}', sizeBytes: 400 },
    { path: 'src/auth-big.ts', content: 'auth token '.repeat(50), sizeBytes: 12_000 },
    { path: 'src/auth-small.ts', content: 'auth token', sizeBytes: 400 },
    { path: 'src/auth-other.ts', content: 'auth token session', sizeBytes: 400 },
  ]);
  const excluded = selectContext(index, 'auth token', {
    selectedPath: 'src/main.ts',
    excludePaths: ['src/auth-small.ts'],
  });
  assert.ok(!excluded.files.some((file) => file.path === 'src/auth-small.ts'));

  const budgeted = selectContext(index, 'auth token', {
    selectedPath: 'src/main.ts',
    tokenBudget: 250,
  });
  const budgetedPaths = budgeted.files.map((file) => file.path);
  assert.ok(!budgetedPaths.includes('src/auth-big.ts'), budgetedPaths.join(','));
  assert.ok(budgetedPaths.includes('src/auth-small.ts'), budgetedPaths.join(','));

  const capped = selectContext(index, 'auth token', {
    selectedPath: 'src/main.ts',
    maxFiles: 2,
  });
  assert.equal(capped.files.length, 2);
});

test('repo map format is bounded', () => {
  const index = buildRepoIndex(fixtureFiles);
  const selection = selectContext(index, 'auth token');
  const map = formatRepoMap(selection.files, 60);
  assert.ok(map.length <= 90);
  assert.match(map, /truncated/);
});

test('workspace index cache hits, then invalidates when a file changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-repo-index-'));
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'auth.ts'), 'export function verifyToken() {}\n', 'utf8');
    await writeFile(join(root, '.env'), 'AUTH_TOKEN=secret\n', 'utf8');
    const files: WorkspaceFile[] = [
      { relativePath: 'src/auth.ts', sizeBytes: 32, kind: 'file' },
      { relativePath: '.env', sizeBytes: 18, kind: 'file' },
    ];
    invalidateRepoIndex(root);
    const first = await getRepoIndex(root, files);
    assert.equal(first.cacheHit, false);
    assert.deepEqual(
      first.index.files.map((file) => file.path),
      ['src/auth.ts'],
    );
    const second = await getRepoIndex(root, files);
    assert.equal(second.cacheHit, true);

    await new Promise((resolve) => setTimeout(resolve, 15));
    await writeFile(
      join(root, 'src', 'auth.ts'),
      'export function verifyToken() {}\nexport function refreshSession() {}\n',
      'utf8',
    );
    const third = await getRepoIndex(root, files);
    assert.equal(third.cacheHit, false);
    assert.ok(
      third.index.files[0]?.symbols.some((symbol) => symbol.name === 'refreshSession'),
      JSON.stringify(third.index.files[0]?.symbols),
    );
  } finally {
    invalidateRepoIndex(root);
    await rm(root, { recursive: true, force: true });
  }
});

test('indexes and queries a generated 500-file project quickly', () => {
  const inputs = Array.from({ length: 500 }, (_unused, index) => ({
    path: `src/module-${Math.floor(index / 20)}/file-${index}.ts`,
    content: [
      `export function handler${index}(input: string) { return input; }`,
      index === 321
        ? 'export function refreshAuthToken(session: string) { return session; }'
        : `export const value${index} = ${index};`,
    ].join('\n'),
  }));
  const started = performance.now();
  const index = buildRepoIndex(inputs);
  const selection = selectContext(index, 'fix auth token refresh');
  const elapsedMs = performance.now() - started;
  assert.equal(index.files.length, 500);
  assert.equal(selection.files[0]?.path, 'src/module-16/file-321.ts');
  assert.ok(elapsedMs < 2_000, `index+query took ${elapsedMs.toFixed(1)}ms`);
});
