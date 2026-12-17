import { isProjectConfigPath, isProtectedWorkspacePath } from './pathSafety.js';

/**
 * Repo map + smart context selection.
 *
 * Symbol extraction is line/regex based on purpose: no parser dependency, fast
 * enough to index a bounded workspace in the main process, and honest about
 * its limits — it finds declarations, not a full AST, so unusual formatting
 * (macros, generated code, multi-line signatures) can be missed. Ranking is
 * BM25 over path, symbol, import, and content tokens, plus small deterministic
 * boosts for the selected file, its imports/importers, same-directory files,
 * and test files when the request asks for tests.
 */

export type SymbolKind =
  'function' | 'method' | 'class' | 'interface' | 'type' | 'enum' | 'constant' | 'module';

export interface RepoSymbol {
  name: string;
  kind: SymbolKind;
  line: number;
  exported?: boolean;
}

export interface RepoFileEntry {
  path: string;
  language: string;
  sizeBytes: number;
  symbols: RepoSymbol[];
  imports: string[];
}

export interface RepoIndexFileInput {
  path: string;
  content?: string;
  sizeBytes?: number;
}

export interface RepoIndex {
  files: RepoFileEntry[];
  /** Weighted term frequencies per file path. */
  termFrequencies: Map<string, Map<string, number>>;
  documentFrequency: Map<string, number>;
  averageDocumentLength: number;
  documentLengths: Map<string, number>;
}

export interface RankedContextFile {
  path: string;
  language: string;
  sizeBytes: number;
  score: number;
  matchedTerms: string[];
  matchedSymbols: string[];
  symbols: RepoSymbol[];
  reason: string;
  /** Force-included by an @file mention in the prompt. */
  mentioned?: boolean;
}

export interface ContextSelection {
  files: RankedContextFile[];
  repoMap: string;
  estimatedTokens: number;
  indexedFiles: number;
  /** @mentions that were refused (protected, binary, or not indexed). */
  rejectedMentions: { path: string; reason: string }[];
}

/** Selection plus index-build facts, as returned to the renderer. */
export interface ContextPreview extends ContextSelection {
  cacheHit: boolean;
  truncated: boolean;
}

export interface SelectContextOptions {
  selectedPath?: string;
  excludePaths?: string[];
  /** @mentioned paths: force-included after the selected file, budget-counted. */
  mentionedPaths?: string[];
  maxFiles?: number;
  /** Estimated-token budget for related files (the selected file is always kept). */
  tokenBudget?: number;
}

const MAX_SYMBOLS_PER_FILE = 200;
const MAX_IMPORTS_PER_FILE = 60;
const MAX_CONTENT_CHARS_INDEXED = 60_000;
const MAX_TERM_FREQUENCY = 24;

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript React',
  js: 'JavaScript',
  jsx: 'JavaScript React',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  py: 'Python',
  go: 'Go',
  rs: 'Rust',
  java: 'Java',
  cs: 'C#',
  c: 'C',
  h: 'C/C++ header',
  cpp: 'C++',
  cc: 'C++',
  cxx: 'C++',
  hpp: 'C++ header',
  php: 'PHP',
  rb: 'Ruby',
  md: 'Markdown',
  json: 'JSON',
  css: 'CSS',
  html: 'HTML',
  sh: 'Shell',
  yml: 'YAML',
  yaml: 'YAML',
  toml: 'TOML',
  sql: 'SQL',
  dart: 'Dart',
  kt: 'Kotlin',
  swift: 'Swift',
  lua: 'Lua',
  ex: 'Elixir',
  exs: 'Elixir',
  hs: 'Haskell',
  scala: 'Scala',
  vue: 'Vue',
  svelte: 'Svelte',
};

const BINARY_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'pdf',
  'zip',
  'gz',
  'tar',
  'exe',
  'dll',
  'so',
  'dylib',
  'bin',
  'gguf',
  'onnx',
  'mp3',
  'mp4',
  'wav',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'class',
  'jar',
  'db',
  'sqlite',
]);

export function languageForPath(path: string): string {
  const name = path.split('/').pop() ?? path;
  if (name === 'Dockerfile') return 'Dockerfile';
  if (name === 'Makefile') return 'Makefile';
  const extension = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
  return LANGUAGE_BY_EXTENSION[extension] ?? 'Text';
}

export function isIndexablePath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/');
  if (isProtectedWorkspacePath(normalized) || isProjectConfigPath(normalized)) return false;
  const name = normalized.split('/').pop() ?? '';
  const extension = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
  return !BINARY_EXTENSIONS.has(extension);
}

const STOP_WORDS = new Set([
  'a',
  'add',
  'an',
  'and',
  'are',
  'change',
  'code',
  'file',
  'files',
  'fix',
  'for',
  'from',
  'how',
  'in',
  'into',
  'is',
  'it',
  'make',
  'me',
  'module',
  'of',
  'on',
  'please',
  'project',
  'that',
  'the',
  'this',
  'to',
  'update',
  'use',
  'using',
  'what',
  'when',
  'where',
  'why',
  'with',
]);

/** Splits identifiers and paths into lowercase terms (camelCase, snake_case, kebab-case). */
export function tokenize(text: string): string[] {
  const spaced = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return (spaced.toLowerCase().match(/[a-z][a-z0-9]+|[a-z]/g) ?? []).filter(
    (term) => term.length >= 2,
  );
}

export function queryTerms(prompt: string): string[] {
  return [...new Set(tokenize(prompt).filter((term) => !STOP_WORDS.has(term)))];
}

interface SymbolRule {
  pattern: RegExp;
  kind: SymbolKind | ((match: RegExpMatchArray, line: string) => SymbolKind);
  nameGroup?: number;
  exportedGroup?: number;
}

const JS_LIKE_RULES: SymbolRule[] = [
  {
    pattern: /^\s*(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/,
    kind: 'function',
    nameGroup: 2,
    exportedGroup: 1,
  },
  {
    pattern: /^\s*(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
    kind: 'class',
    nameGroup: 2,
    exportedGroup: 1,
  },
  {
    pattern: /^\s*(export\s+)?interface\s+([A-Za-z_$][\w$]*)/,
    kind: 'interface',
    nameGroup: 2,
    exportedGroup: 1,
  },
  {
    pattern: /^\s*(export\s+)?(?:type|enum)\s+([A-Za-z_$][\w$]*)\s*[=<{]/,
    kind: 'type',
    nameGroup: 2,
    exportedGroup: 1,
  },
  {
    pattern:
      /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
    kind: 'function',
    nameGroup: 2,
    exportedGroup: 1,
  },
  {
    pattern: /^\s*(export\s+)?(?:const|let|var)\s+([A-Z][A-Z0-9_]{2,})\s*=/,
    kind: 'constant',
    nameGroup: 2,
    exportedGroup: 1,
  },
  {
    // Class/object methods: indented name(args) { or name(args): Type {
    pattern:
      /^\s{2,}(?:(?:public|private|protected|static|async|get|set|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/,
    kind: 'method',
  },
];

const PYTHON_RULES: SymbolRule[] = [
  {
    pattern: /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
    kind: (match) => ((match[1] ?? '').length > 0 ? 'method' : 'function'),
    nameGroup: 2,
  },
  { pattern: /^\s*class\s+([A-Za-z_]\w*)\s*[:(]/, kind: 'class' },
];

const GO_RULES: SymbolRule[] = [
  { pattern: /^func\s+\([^)]*\)\s+([A-Za-z_]\w*)\s*\(/, kind: 'method' },
  { pattern: /^func\s+([A-Za-z_]\w*)\s*\(/, kind: 'function' },
  { pattern: /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/, kind: 'type' },
  { pattern: /^type\s+([A-Za-z_]\w*)\s+/, kind: 'type' },
];

const RUST_RULES: SymbolRule[] = [
  {
    pattern: /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([a-z_]\w*)\s*[<(]/,
    kind: 'function',
    nameGroup: 2,
    exportedGroup: 1,
  },
  {
    pattern: /^\s*(pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union)\s+([A-Z]\w*)/,
    kind: 'type',
    nameGroup: 2,
    exportedGroup: 1,
  },
  { pattern: /^\s*impl(?:<[^>]*>)?\s+(?:[\w:]+\s+for\s+)?([A-Z]\w*)/, kind: 'type' },
  {
    pattern: /^\s*(pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Z][A-Z0-9_]*)\s*:/,
    kind: 'constant',
    nameGroup: 2,
    exportedGroup: 1,
  },
  {
    pattern: /^\s*(pub(?:\([^)]*\))?\s+)?mod\s+([a-z_]\w*)\s*[;{]/,
    kind: 'module',
    nameGroup: 2,
    exportedGroup: 1,
  },
];

const JAVA_LIKE_RULES: SymbolRule[] = [
  {
    pattern:
      /^\s*(?:public\s+|private\s+|protected\s+|final\s+|abstract\s+|static\s+|sealed\s+)*(?:class|interface|enum|record)\s+([A-Z]\w*)/,
    kind: 'class',
  },
  {
    pattern:
      /^\s+(?:public|private|protected|static|final|synchronized|abstract|override|virtual|async|sealed|internal)[\w\s<>\[\],?]*?\s([a-zA-Z_]\w*)\s*\([^)]*\)\s*(?:throws\s+[\w,\s]+)?[{;]/,
    kind: 'method',
  },
];

const C_LIKE_RULES: SymbolRule[] = [
  {
    pattern: /^\s*(?:class|struct|enum(?:\s+class)?|union)\s+([A-Za-z_]\w*)\s*[:{;]/,
    kind: 'type',
  },
  { pattern: /^\s*namespace\s+([A-Za-z_][\w:]*)\s*\{/, kind: 'module' },
  {
    pattern: /^[A-Za-z_][\w:<>*&,\s]*?\b([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?:const\s*)?\{/,
    kind: 'function',
  },
];

const PHP_RULES: SymbolRule[] = [
  {
    pattern: /^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/,
    kind: 'class',
  },
  {
    pattern:
      /^\s+(?:public|private|protected|static|abstract|final|\s)*function\s+&?([A-Za-z_]\w*)\s*\(/,
    kind: 'method',
  },
  { pattern: /^\s*function\s+&?([A-Za-z_]\w*)\s*\(/, kind: 'function' },
];

const RUBY_RULES: SymbolRule[] = [
  { pattern: /^\s*def\s+(?:self\.)?([a-z_]\w*[!?=]?)/, kind: 'method' },
  { pattern: /^\s*(?:class|module)\s+([A-Z][\w:]*)/, kind: 'class' },
];

const DART_RULES: SymbolRule[] = [
  {
    pattern: /^\s*(?:abstract\s+|final\s+|sealed\s+)?(?:class|mixin|enum|extension)\s+([A-Z]\w*)/,
    kind: 'class',
  },
  {
    pattern: /^\s{2}[\w<>\[\]?]+\s+([a-z_]\w*)\s*\([^)]*\)\s*(?:async\s*)?[{;]/,
    kind: 'method',
  },
  { pattern: /^[\w<>\[\]?]+\s+([a-z_]\w*)\s*\([^)]*\)\s*(?:async\s*)?[{;]/, kind: 'function' },
];

function rulesForLanguage(language: string): SymbolRule[] {
  switch (language) {
    case 'TypeScript':
    case 'TypeScript React':
    case 'JavaScript':
    case 'JavaScript React':
    case 'Vue':
    case 'Svelte':
      return JS_LIKE_RULES;
    case 'Python':
      return PYTHON_RULES;
    case 'Go':
      return GO_RULES;
    case 'Rust':
      return RUST_RULES;
    case 'Java':
    case 'C#':
    case 'Kotlin':
    case 'Scala':
      return JAVA_LIKE_RULES;
    case 'C':
    case 'C++':
    case 'C/C++ header':
    case 'C++ header':
      return C_LIKE_RULES;
    case 'PHP':
      return PHP_RULES;
    case 'Ruby':
      return RUBY_RULES;
    case 'Dart':
      return DART_RULES;
    default:
      return [];
  }
}

const NON_SYMBOL_NAMES = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'else',
  'do',
  'new',
  'typeof',
  'sizeof',
  'constructor',
]);

function extractImports(language: string, lines: string[]): string[] {
  const imports: string[] = [];
  const push = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed && imports.length < MAX_IMPORTS_PER_FILE && !imports.includes(trimmed))
      imports.push(trimmed);
  };
  let inGoImportBlock = false;
  for (const line of lines) {
    if (imports.length >= MAX_IMPORTS_PER_FILE) break;
    switch (language) {
      case 'TypeScript':
      case 'TypeScript React':
      case 'JavaScript':
      case 'JavaScript React':
      case 'Vue':
      case 'Svelte':
        push(line.match(/^\s*import\s+(?:[^'"]*\s+from\s+)?['"]([^'"]+)['"]/)?.[1]);
        push(line.match(/^\s*export\s+[^'"]*\s+from\s+['"]([^'"]+)['"]/)?.[1]);
        push(line.match(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/)?.[1]);
        push(line.match(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/)?.[1]);
        break;
      case 'Python':
        push(line.match(/^\s*from\s+([\w.]+)\s+import\b/)?.[1]);
        push(line.match(/^\s*import\s+([\w.]+)/)?.[1]);
        break;
      case 'Go':
        if (/^\s*import\s*\(/.test(line)) inGoImportBlock = true;
        else if (inGoImportBlock && /^\s*\)/.test(line)) inGoImportBlock = false;
        else if (inGoImportBlock) push(line.match(/"([^"]+)"/)?.[1]);
        else push(line.match(/^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/)?.[1]);
        break;
      case 'Rust':
        push(line.match(/^\s*(?:pub\s+)?use\s+([\w:]+)/)?.[1]);
        push(line.match(/^\s*(?:pub\s+)?mod\s+([a-z_]\w*)\s*;/)?.[1]);
        break;
      case 'Java':
      case 'C#':
      case 'Kotlin':
      case 'Scala':
        push(line.match(/^\s*(?:import|using)\s+(?:static\s+)?([\w.]+)\s*;/)?.[1]);
        break;
      case 'C':
      case 'C++':
      case 'C/C++ header':
      case 'C++ header':
        push(line.match(/^\s*#include\s*[<"]([^>"]+)[>"]/)?.[1]);
        break;
      case 'PHP':
        push(line.match(/^\s*use\s+([\w\\]+)\s*;/)?.[1]);
        push(line.match(/\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/)?.[1]);
        break;
      case 'Ruby':
        push(line.match(/^\s*require(?:_relative)?\s+['"]([^'"]+)['"]/)?.[1]);
        break;
      case 'Dart':
        push(line.match(/^\s*import\s+['"]([^'"]+)['"]/)?.[1]);
        break;
      default:
        break;
    }
  }
  return imports;
}

/** Extracts declarations and imports from one file. Regex-based; see module note. */
export function extractSymbols(
  path: string,
  content: string,
): { language: string; symbols: RepoSymbol[]; imports: string[] } {
  const language = languageForPath(path);
  const lines = content.split(/\r?\n/);
  const rules = rulesForLanguage(language);
  const symbols: RepoSymbol[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < lines.length && symbols.length < MAX_SYMBOLS_PER_FILE; index += 1) {
    const line = lines[index] ?? '';
    if (line.length > 400) continue;
    for (const rule of rules) {
      const match = line.match(rule.pattern);
      if (!match) continue;
      const name = match[rule.nameGroup ?? 1];
      if (!name || NON_SYMBOL_NAMES.has(name)) continue;
      const kind = typeof rule.kind === 'function' ? rule.kind(match, line) : rule.kind;
      const key = `${kind}:${name}:${index + 1}`;
      if (seen.has(key)) continue;
      seen.add(key);
      symbols.push({
        name,
        kind,
        line: index + 1,
        ...(rule.exportedGroup && match[rule.exportedGroup] ? { exported: true } : {}),
      });
      break;
    }
  }
  return { language, symbols, imports: extractImports(language, lines) };
}

function addTerms(frequencies: Map<string, number>, text: string, weight: number): void {
  for (const term of tokenize(text)) {
    const next = Math.min(MAX_TERM_FREQUENCY, (frequencies.get(term) ?? 0) + weight);
    frequencies.set(term, next);
  }
}

/**
 * Builds the BM25 index. Protected paths (secrets, credentials, dependencies,
 * build output, project config) and binary files are never indexed, even if
 * the caller passes them.
 */
export function buildRepoIndex(inputs: RepoIndexFileInput[]): RepoIndex {
  const files: RepoFileEntry[] = [];
  const termFrequencies = new Map<string, Map<string, number>>();
  const documentFrequency = new Map<string, number>();
  const documentLengths = new Map<string, number>();

  for (const input of inputs) {
    const path = input.path.replaceAll('\\', '/');
    if (!isIndexablePath(path) || termFrequencies.has(path)) continue;
    const content = input.content ?? '';
    const { language, symbols, imports } =
      content.length > 0
        ? extractSymbols(path, content)
        : { language: languageForPath(path), symbols: [], imports: [] };
    const sizeBytes =
      input.sizeBytes ?? (content ? new TextEncoder().encode(content).byteLength : 0);
    files.push({ path, language, sizeBytes, symbols, imports });

    const frequencies = new Map<string, number>();
    addTerms(frequencies, path, 3);
    for (const symbol of symbols) addTerms(frequencies, symbol.name, 3);
    for (const imported of imports) addTerms(frequencies, imported, 2);
    if (content) addTerms(frequencies, content.slice(0, MAX_CONTENT_CHARS_INDEXED), 1);
    termFrequencies.set(path, frequencies);
    let length = 0;
    for (const [term, frequency] of frequencies) {
      length += frequency;
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
    documentLengths.set(path, Math.max(1, length));
  }

  files.sort((left, right) => left.path.localeCompare(right.path));
  const totalLength = [...documentLengths.values()].reduce((sum, value) => sum + value, 0);
  return {
    files,
    termFrequencies,
    documentFrequency,
    documentLengths,
    averageDocumentLength: files.length > 0 ? totalLength / files.length : 1,
  };
}

function stemOf(path: string): string {
  return (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '').toLowerCase();
}

function directoryOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index >= 0 ? path.slice(0, index) : '';
}

/** Resolves a relative import to an indexed path by stem match, when unambiguous enough. */
function importTargets(entry: RepoFileEntry, byStem: Map<string, string[]>): Set<string> {
  const targets = new Set<string>();
  for (const imported of entry.imports) {
    const stem = stemOf(imported.replace(/\\/g, '/'));
    for (const candidate of byStem.get(stem) ?? []) {
      if (candidate !== entry.path) targets.add(candidate);
    }
  }
  return targets;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;

/**
 * Ranks files for a prompt and selects a bounded context set. The selected
 * file is always first; related files must earn a positive score and fit the
 * estimated-token budget. Ordering is deterministic (score, then path).
 */
export function selectContext(
  index: RepoIndex,
  prompt: string,
  options: SelectContextOptions = {},
): ContextSelection {
  const maxFiles = Math.max(1, options.maxFiles ?? 6);
  const tokenBudget = options.tokenBudget ?? 6_000;
  const excluded = new Set((options.excludePaths ?? []).map((path) => path.replaceAll('\\', '/')));
  const selectedPath = options.selectedPath?.replaceAll('\\', '/');
  const terms = queryTerms(prompt);
  const wantsTests = /\b(test|tests|testing|spec|coverage)\b/i.test(prompt);
  const totalDocuments = Math.max(1, index.files.length);

  const byStem = new Map<string, string[]>();
  for (const file of index.files) {
    const stem = stemOf(file.path);
    byStem.set(stem, [...(byStem.get(stem) ?? []), file.path]);
  }
  const selectedEntry = selectedPath
    ? index.files.find((file) => file.path === selectedPath)
    : undefined;
  const selectedImports = selectedEntry ? importTargets(selectedEntry, byStem) : new Set<string>();
  const importersOfSelected = new Set<string>();
  if (selectedEntry) {
    for (const file of index.files) {
      if (file.path !== selectedEntry.path && importTargets(file, byStem).has(selectedEntry.path))
        importersOfSelected.add(file.path);
    }
  }

  const ranked: RankedContextFile[] = [];
  for (const file of index.files) {
    if (excluded.has(file.path)) continue;
    const frequencies = index.termFrequencies.get(file.path) ?? new Map<string, number>();
    const documentLength = index.documentLengths.get(file.path) ?? 1;
    let score = 0;
    const matchedTerms: string[] = [];
    for (const term of terms) {
      const frequency = frequencies.get(term) ?? 0;
      if (frequency === 0) continue;
      matchedTerms.push(term);
      const documentsWithTerm = index.documentFrequency.get(term) ?? 0;
      const idf = Math.log(
        1 + (totalDocuments - documentsWithTerm + 0.5) / (documentsWithTerm + 0.5),
      );
      const denominator =
        frequency +
        BM25_K1 * (1 - BM25_B + BM25_B * (documentLength / index.averageDocumentLength));
      score += idf * ((frequency * (BM25_K1 + 1)) / denominator);
    }
    const matchedSymbols = file.symbols
      .filter((symbol) => tokenize(symbol.name).some((term) => terms.includes(term)))
      .map((symbol) => symbol.name)
      .slice(0, 6);

    const reasons: string[] = [];
    if (matchedTerms.length > 0) reasons.push(`matches ${matchedTerms.slice(0, 4).join(', ')}`);
    if (selectedEntry && file.path !== selectedEntry.path) {
      if (selectedImports.has(file.path)) {
        score += 2.5;
        reasons.push(`imported by ${selectedEntry.path}`);
      }
      if (importersOfSelected.has(file.path)) {
        score += 2;
        reasons.push(`imports ${selectedEntry.path}`);
      }
      if (directoryOf(file.path) === directoryOf(selectedEntry.path) && score > 0) {
        score += 0.4;
        reasons.push('same folder as selected file');
      }
      if (
        wantsTests &&
        (/(^|\/)(__tests__|test|tests)\//.test(file.path) ||
          /\.(test|spec)\.[^.]+$/.test(file.path) ||
          stemOf(file.path).startsWith(stemOf(selectedEntry.path)))
      ) {
        score += 3;
        reasons.push('test file for this request');
      }
    }

    ranked.push({
      path: file.path,
      language: file.language,
      sizeBytes: file.sizeBytes,
      score: Math.round(score * 100) / 100,
      matchedTerms,
      matchedSymbols,
      symbols: file.symbols.slice(0, 12),
      reason: reasons.join(' · ') || 'related by content',
    });
  }

  ranked.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));

  const files: RankedContextFile[] = [];
  const included = new Set<string>();
  let estimatedTokens = 0;
  if (selectedEntry && !excluded.has(selectedEntry.path)) {
    const selected = ranked.find((file) => file.path === selectedEntry.path);
    if (selected) {
      files.push({ ...selected, reason: 'selected file' });
      included.add(selected.path);
      estimatedTokens += Math.ceil(Math.min(selected.sizeBytes, 48_000) / 4);
    }
  }
  // @mentions are force-included next (deduped against the selected file and
  // each other) and consume the related-file token budget, so smart-context
  // picks only fill what is left. Protected/binary/unindexed mentions are
  // refused with a reason instead of entering context.
  const rejectedMentions: { path: string; reason: string }[] = [];
  let relatedTokens = 0;
  for (const rawPath of options.mentionedPaths ?? []) {
    const path = rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
    if (included.has(path) || excluded.has(path)) continue;
    if (isProtectedWorkspacePath(path) || isProjectConfigPath(path)) {
      rejectedMentions.push({
        path,
        reason: 'Protected path — never sent to the model.',
      });
      continue;
    }
    const entry = ranked.find((file) => file.path === path);
    if (!entry) {
      rejectedMentions.push({
        path,
        reason: isIndexablePath(path)
          ? 'Not found in the indexed project files.'
          : 'Binary files cannot be included as context.',
      });
      continue;
    }
    if (files.length >= maxFiles) {
      rejectedMentions.push({ path, reason: 'Context file limit reached.' });
      continue;
    }
    const tokens = Math.ceil(Math.min(entry.sizeBytes, 12_000) / 4);
    files.push({ ...entry, reason: 'mentioned with @', mentioned: true });
    included.add(path);
    relatedTokens += tokens;
    estimatedTokens += tokens;
  }
  for (const candidate of ranked) {
    if (files.length >= maxFiles) break;
    if (included.has(candidate.path) || candidate.score <= 0) continue;
    const candidateTokens = Math.ceil(Math.min(candidate.sizeBytes, 12_000) / 4);
    // Related files share the token budget; a smaller later file may still fit.
    if (relatedTokens + candidateTokens > tokenBudget) continue;
    files.push(candidate);
    included.add(candidate.path);
    relatedTokens += candidateTokens;
    estimatedTokens += candidateTokens;
  }

  return {
    files,
    repoMap: formatRepoMap(files),
    estimatedTokens,
    indexedFiles: index.files.length,
    rejectedMentions,
  };
}

/** Compact repo-map summary for the model prompt: top symbols and imports per file. */
export function formatRepoMap(
  files: Array<Pick<RankedContextFile, 'path' | 'language' | 'symbols'>>,
  maxChars = 4_000,
): string {
  const lines = files.map((file) => {
    const symbols = file.symbols
      .slice(0, 10)
      .map((symbol) => `${symbol.name} (${symbol.kind}, line ${symbol.line})`)
      .join(', ');
    return `- ${file.path} [${file.language}]${symbols ? `: ${symbols}` : ''}`;
  });
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… (repo map truncated)` : text;
}
