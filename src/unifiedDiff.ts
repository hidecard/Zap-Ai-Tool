import type { FileDiff } from './domain.js';
import { isProjectConfigPath, isProtectedWorkspacePath } from './pathSafety.js';

/**
 * Strict unified-diff (partial patch) support.
 *
 * A model may propose a unified diff instead of whole-file replacements.
 * The diff is parsed and applied here, purely, against the exact current
 * contents supplied by the caller. The result is ordinary {@link FileDiff}
 * entries, so hunk review, transactional apply, backup and rollback are
 * reused unchanged. Nothing is written by this module.
 *
 * Strictness is deliberate: context and removed lines must match the current
 * file exactly (a unique offset search is allowed when line numbers drift),
 * paths are confined to the workspace, protected/project-config paths are
 * refused, and any mismatch rejects the whole patch — never a partial apply.
 */

export const MAX_PATCH_FILES = 8;
export const MAX_PATCH_HUNKS_PER_FILE = 32;
export const MAX_PATCH_HUNKS_TOTAL = 64;
export const MAX_PATCH_LINES = 4_000;

export class UnifiedDiffError extends Error {}

export interface UnifiedHunkLine {
  kind: 'context' | 'removed' | 'added';
  text: string;
  /** True when a `\ No newline at end of file` marker follows this line. */
  noNewline?: boolean;
}

export interface UnifiedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: UnifiedHunkLine[];
}

export interface UnifiedFilePatch {
  /** Workspace-relative path, or undefined when creating (`--- /dev/null`). */
  oldPath?: string;
  /** Workspace-relative path, or undefined when deleting (`+++ /dev/null`). */
  newPath?: string;
  hunks: UnifiedHunk[];
}

function fail(message: string): never {
  throw new UnifiedDiffError(message);
}

function normalizePatchPath(raw: string, side: string): string | undefined {
  let value = raw.trim();
  // Strip a trailing tab-separated timestamp, as produced by `diff -u`.
  const tab = value.indexOf('\t');
  if (tab >= 0) value = value.slice(0, tab).trim();
  if (value === '/dev/null') return undefined;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      value = JSON.parse(value) as string;
    } catch {
      fail(`Malformed quoted ${side} path in patch: ${raw}`);
    }
  }
  value = value.replaceAll('\\', '/');
  if (value.startsWith('a/') || value.startsWith('b/')) value = value.slice(2);
  if (
    !value ||
    value.startsWith('/') ||
    /^[a-z]:/i.test(value) ||
    value.includes('\0') ||
    value.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    fail(`Unsafe ${side} path in patch: ${raw.trim()}`);
  if (isProtectedWorkspacePath(value))
    fail(`Patch touches a protected path and was refused: ${value}`);
  if (isProjectConfigPath(value))
    fail(`Project instruction files are human-owned and cannot be patched: ${value}`);
  return value;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parses a unified diff, throwing {@link UnifiedDiffError} with a clear reason. */
export function parseUnifiedDiff(raw: string): UnifiedFilePatch[] {
  if (typeof raw !== 'string' || !raw.trim()) fail('Patch is empty.');
  const fenced = raw.match(/```(?:diff|patch)?\s*\n([\s\S]*?)```/i)?.[1];
  const text = (fenced ?? raw).replaceAll('\r\n', '\n');
  const lines = text.split('\n');
  if (lines.length > MAX_PATCH_LINES)
    fail(`Patch is too large (more than ${MAX_PATCH_LINES} lines).`);

  const files: UnifiedFilePatch[] = [];
  let totalHunks = 0;
  let index = 0;
  const peek = (): string => lines[index] ?? '';

  while (index < lines.length) {
    const line = peek();
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    // Optional git preamble lines before each file header.
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ')
    ) {
      index += 1;
      continue;
    }
    if (!line.startsWith('--- '))
      fail(`Expected a "--- a/path" file header in patch, got: ${line.slice(0, 120)}`);
    const oldPath = normalizePatchPath(line.slice(4), 'old');
    index += 1;
    if (!peek().startsWith('+++ '))
      fail(`Expected a "+++ b/path" header after "--- ${oldPath ?? '/dev/null'}".`);
    const newPath = normalizePatchPath(peek().slice(4), 'new');
    index += 1;
    if (oldPath === undefined && newPath === undefined)
      fail('Patch file header has /dev/null on both sides.');
    if (oldPath !== undefined && newPath !== undefined && oldPath !== newPath)
      fail(
        `Renames are not supported in patches (${oldPath} -> ${newPath}); propose a delete plus a create instead.`,
      );

    const hunks: UnifiedHunk[] = [];
    while (peek().startsWith('@@')) {
      const match = HUNK_HEADER.exec(peek());
      if (!match) fail(`Malformed hunk header: ${peek().slice(0, 120)}`);
      const hunk: UnifiedHunk = {
        oldStart: Number(match[1]),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      };
      index += 1;
      let oldSeen = 0;
      let newSeen = 0;
      while (oldSeen < hunk.oldCount || newSeen < hunk.newCount) {
        if (index >= lines.length)
          fail(
            `Hunk for ${newPath ?? oldPath} ends early: header promises ${hunk.oldCount} old / ${hunk.newCount} new lines.`,
          );
        const body = lines[index]!;
        index += 1;
        if (body.startsWith('\\')) {
          const previous = hunk.lines.at(-1);
          if (!previous || !body.startsWith('\\ No newline'))
            fail(`Unexpected "${body.slice(0, 60)}" line inside hunk.`);
          previous.noNewline = true;
          continue;
        }
        // A completely empty line is how some tools emit an empty context line.
        const marker = body === '' ? ' ' : body[0];
        const content = body === '' ? '' : body.slice(1);
        if (marker === ' ') {
          hunk.lines.push({ kind: 'context', text: content });
          oldSeen += 1;
          newSeen += 1;
        } else if (marker === '-') {
          hunk.lines.push({ kind: 'removed', text: content });
          oldSeen += 1;
        } else if (marker === '+') {
          hunk.lines.push({ kind: 'added', text: content });
          newSeen += 1;
        } else {
          fail(`Malformed hunk line (must start with space, + or -): ${body.slice(0, 120)}`);
        }
        if (oldSeen > hunk.oldCount || newSeen > hunk.newCount)
          fail(`Hunk for ${newPath ?? oldPath} has more lines than its header promises.`);
      }
      // A trailing "\ No newline" marker belongs to the last body line.
      if (peek().startsWith('\\ No newline')) {
        const previous = hunk.lines.at(-1);
        if (previous) previous.noNewline = true;
        index += 1;
      }
      if (hunk.lines.every((entry) => entry.kind === 'context'))
        fail(`Hunk for ${newPath ?? oldPath} changes nothing.`);
      hunks.push(hunk);
      totalHunks += 1;
      if (hunks.length > MAX_PATCH_HUNKS_PER_FILE)
        fail(`Patch has more than ${MAX_PATCH_HUNKS_PER_FILE} hunks for one file.`);
      if (totalHunks > MAX_PATCH_HUNKS_TOTAL)
        fail(`Patch has more than ${MAX_PATCH_HUNKS_TOTAL} hunks in total.`);
    }
    if (hunks.length === 0) fail(`Patch for ${newPath ?? oldPath} contains no hunks.`);
    files.push({
      ...(oldPath === undefined ? {} : { oldPath }),
      ...(newPath === undefined ? {} : { newPath }),
      hunks,
    });
    if (files.length > MAX_PATCH_FILES) fail(`Patch touches more than ${MAX_PATCH_FILES} files.`);
  }

  if (files.length === 0) fail('No file patches found. Expected a unified diff.');
  const seen = new Set<string>();
  for (const file of files) {
    const path = (file.newPath ?? file.oldPath)!;
    const key = path.toLowerCase();
    if (seen.has(key)) fail(`Patch touches ${path} more than once.`);
    seen.add(key);
  }
  return files;
}

/** True when the text looks like a unified diff rather than a JSON proposal. */
export function looksLikeUnifiedDiff(raw: string): boolean {
  const text = raw.trim();
  return (
    text.startsWith('diff --git ') || text.startsWith('--- ') || /^```(?:diff|patch)\b/i.test(text)
  );
}

interface SplitContent {
  lines: string[];
  finalNewline: boolean;
  crlf: boolean;
}

function splitContent(content: string): SplitContent {
  const crlf = content.includes('\r\n');
  const normalized = content.replaceAll('\r\n', '\n');
  if (normalized === '') return { lines: [], finalNewline: false, crlf };
  const finalNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (finalNewline) lines.pop();
  return { lines, finalNewline, crlf };
}

function joinContent(lines: string[], finalNewline: boolean, crlf: boolean): string {
  const joined = lines.join('\n') + (finalNewline && lines.length > 0 ? '\n' : '');
  return crlf ? joined.replaceAll('\n', '\r\n') : joined;
}

function applyHunks(path: string, before: string, hunks: UnifiedHunk[]): string {
  const split = splitContent(before);
  const result = [...split.lines];
  let finalNewline = split.finalNewline;
  let offset = 0;
  let searchFrom = 0;

  for (const hunk of hunks) {
    const oldLines = hunk.lines.filter((entry) => entry.kind !== 'added');
    const newLines = hunk.lines.filter((entry) => entry.kind !== 'removed');
    const expected = (hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1) + offset;

    const matchesAt = (start: number): boolean =>
      start >= 0 &&
      start + oldLines.length <= result.length &&
      oldLines.every((entry, i) => result[start + i] === entry.text);

    let start = -1;
    if (oldLines.length === 0) {
      // Pure insertion: the position must be exact, there is no context to search.
      if (expected < searchFrom || expected > result.length)
        fail(
          `Patch does not apply to ${path}: insertion point at line ${hunk.oldStart} is out of range.`,
        );
      start = expected;
    } else if (matchesAt(expected) && expected >= searchFrom) {
      start = expected;
    } else {
      // Line numbers drifted: accept only a unique exact match of the whole
      // context+removed block after the previous hunk. Ambiguity rejects.
      const candidates: number[] = [];
      for (let i = searchFrom; i + oldLines.length <= result.length; i += 1)
        if (matchesAt(i)) candidates.push(i);
      if (candidates.length === 0)
        fail(
          `Patch does not apply to ${path}: context around line ${hunk.oldStart} does not match the current file. Re-read the file and propose a fresh patch.`,
        );
      if (candidates.length > 1)
        fail(
          `Patch does not apply to ${path}: context around line ${hunk.oldStart} matches ${candidates.length} places, so the target is ambiguous. Add more context lines.`,
        );
      start = candidates[0]!;
    }

    const touchesEnd = start + oldLines.length === result.length;
    result.splice(start, oldLines.length, ...newLines.map((entry) => entry.text));
    if (touchesEnd) {
      const lastNew = newLines.at(-1);
      if (lastNew) finalNewline = !lastNew.noNewline;
      else if (result.length === 0) finalNewline = false;
    }
    offset += newLines.length - oldLines.length;
    searchFrom = start + newLines.length;
  }
  return joinContent(result, finalNewline, split.crlf);
}

/**
 * Applies a unified diff against exact current contents.
 *
 * `current` maps workspace-relative paths to their current content, or null
 * when the file does not exist. Every patched path must be present in the
 * map. Returns reviewable {@link FileDiff} entries; throws
 * {@link UnifiedDiffError} with a clear reason and applies nothing on error.
 */
export function resolveUnifiedDiff(
  raw: string,
  current: ReadonlyMap<string, string | null>,
): FileDiff[] {
  const files = parseUnifiedDiff(raw);
  const diffs: FileDiff[] = [];
  for (const file of files) {
    const path = (file.newPath ?? file.oldPath)!;
    if (!current.has(path))
      fail(`Patch target ${path} was not inspected against disk; refusing to guess.`);
    const existing = current.get(path) ?? null;
    if (file.oldPath === undefined) {
      if (existing !== null) fail(`Patch creates ${path}, but it already exists.`);
      const after = applyHunks(path, '', file.hunks);
      if (after === '') fail(`Patch creates ${path} with no content.`);
      diffs.push({ path, before: '', after, isNew: true });
    } else if (file.newPath === undefined) {
      if (existing === null) fail(`Patch deletes ${path}, but it does not exist.`);
      const after = applyHunks(path, existing, file.hunks);
      if (after !== '')
        fail(
          `Patch deletes ${path} but leaves content behind; delete every line or keep the file.`,
        );
      diffs.push({ path, before: existing, after: '', isNew: false, isDeleted: true });
    } else {
      if (existing === null) fail(`Patch updates ${path}, but it does not exist.`);
      const after = applyHunks(path, existing, file.hunks);
      if (after === existing) fail(`Patch leaves ${path} unchanged.`);
      diffs.push({ path, before: existing, after, isNew: false });
    }
  }
  return diffs;
}

/** Paths a patch touches, for callers that must read current contents first. */
export function unifiedDiffPaths(raw: string): string[] {
  return parseUnifiedDiff(raw).map((file) => (file.newPath ?? file.oldPath)!);
}
