import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join, posix, resolve, win32 } from 'node:path';
import type { FileDiff } from './domain.js';
import { isProtectedWorkspacePath } from './pathSafety.js';
import { readWorkspaceFileIfExists } from './tools.js';

const run = promisify(execFile);

export type GitChangeStatus =
  'added' | 'deleted' | 'modified' | 'renamed' | 'untracked' | 'conflicted' | 'typechange';

export interface GitStatusEntry {
  /** Path relative to the workspace root. */
  path: string;
  status: GitChangeStatus;
  /** Index differs from HEAD (or the file is newly added to the index). */
  staged: boolean;
  /** Working tree differs from the index (or the file is untracked). */
  unstaged: boolean;
  /** Secret/credential/build path: shown for warning, never stageable here. */
  protected: boolean;
  originalPath?: string;
}

export interface GitCommitResult {
  /** Full SHA of the new commit. */
  commit: string;
  /** First line of the commit message. */
  summary: string;
  /** Workspace-relative paths that were committed. */
  files: string[];
}

export interface GitSnapshot {
  available: boolean;
  repositoryRoot?: string;
  branch?: string;
  message?: string;
  entries: GitStatusEntry[];
}

export interface GitFileDiff {
  path: string;
  status: GitChangeStatus;
  diff: FileDiff;
}

const GIT_TIMEOUT_MS = 30_000;

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
  };
  if (process.platform === 'win32') {
    // A packaged GUI app can start with a minimal environment. git.exe and
    // the helpers it spawns need SystemRoot/ComSpec/PATHEXT, and PATH may
    // arrive under the `Path` spelling only.
    env.SystemRoot ??= env.windir ?? 'C:\\Windows';
    env.windir ??= env.SystemRoot;
    env.ComSpec ??= join(env.SystemRoot, 'System32', 'cmd.exe');
    env.PATHEXT ??= '.COM;.EXE;.BAT;.CMD';
    env.PATH ??= env.Path;
    env.Path ??= env.PATH;
  }
  return env;
}

function gitErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'stderr' in error && error.stderr)
    return String(error.stderr).trim();
  if (error && typeof error === 'object' && 'stdout' in error && error.stdout)
    return String(error.stdout).trim();
  return error instanceof Error ? error.message : String(error);
}

async function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await run(
    process.platform === 'win32' ? 'git.exe' : 'git',
    [
      '-C',
      cwd,
      '--no-pager',
      '-c',
      'core.quotepath=false',
      // The user explicitly selected this workspace; trust exactly it so a
      // repository owned by another account still reports status instead of
      // failing with "dubious ownership".
      '-c',
      `safe.directory=${cwd.replaceAll('\\', '/')}`,
      ...args,
    ],
    { env: gitEnv(), timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  return stdout;
}

/**
 * Canonical form of a directory for path comparison. On Windows this
 * expands 8.3 short names, resolves junctions/symlinks, and returns the
 * on-disk casing, so a root reported by git (`C:/Users/...`) compares
 * equal to the same folder picked through the OS (`C:\Users\RUNNER~1\...`).
 */
async function canonicalDirectory(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function mapStatus(code: string): GitChangeStatus {
  if (code === '??') return 'untracked';
  if (code === 'UU' || code === 'AA' || code === 'DD' || code === 'AU' || code === 'UA')
    return 'conflicted';
  if (code.includes('A')) return 'added';
  if (code.includes('D')) return 'deleted';
  if (code.includes('R')) return 'renamed';
  if (code.includes('T')) return 'typechange';
  return 'modified';
}

/**
 * Reads porcelain status for the workspace. Paths outside the workspace are
 * dropped so a parent repository cannot leak unrelated files into the app.
 */
export async function readGitStatus(workspaceRoot: string): Promise<GitSnapshot> {
  let repositoryRoot: string;
  try {
    repositoryRoot = (await git(workspaceRoot, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    return { available: false, entries: [], message: 'This folder is not a Git repository.' };
  }
  if (!repositoryRoot)
    return { available: false, entries: [], message: 'Git repository not found.' };
  // Compare canonical forms: git reports forward-slash paths on Windows,
  // while the workspace may carry backslashes, short names, or a junction.
  repositoryRoot = await canonicalDirectory(repositoryRoot);
  const canonicalWorkspace = await canonicalDirectory(workspaceRoot);

  let branch: string | undefined;
  try {
    branch = (await git(workspaceRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  } catch {
    branch = undefined;
  }

  let entries: GitStatusEntry[] = [];
  try {
    const raw = await git(workspaceRoot, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    ]);
    const fields = raw.split('\0').filter((field) => field.length > 0);
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index];
      if (!field || field.length < 3) continue;
      const code = field.slice(0, 2);
      const repoPath = field.slice(3);
      const staged = code[0] !== ' ' && code[0] !== '?';
      const unstaged = code[1] !== ' ';
      const status = mapStatus(code);
      let originalPath: string | undefined;
      let target = repoPath;
      if (status === 'renamed') {
        originalPath = fields[index + 1];
        index += 1;
      }
      const workspacePath = normalizeWorkspacePath(repositoryRoot, canonicalWorkspace, target);
      if (!workspacePath) continue;
      entries.push({
        path: workspacePath,
        status,
        staged,
        unstaged,
        protected: isProtectedWorkspacePath(workspacePath),
        ...(originalPath
          ? {
              originalPath:
                normalizeWorkspacePath(repositoryRoot, canonicalWorkspace, originalPath) ??
                originalPath,
            }
          : {}),
      });
    }
  } catch (error) {
    return {
      available: true,
      repositoryRoot,
      ...(branch === undefined ? {} : { branch }),
      entries: [],
      message: `git status failed: ${gitErrorMessage(error)}`,
    };
  }

  entries.sort((left, right) => left.path.localeCompare(right.path));
  return {
    available: true,
    repositoryRoot,
    ...(branch === undefined ? {} : { branch }),
    entries,
  };
}

/**
 * Maps a repository-relative porcelain path into the workspace, or returns
 * undefined when it falls outside. Windows paths compare case-insensitively
 * and mix `/` (git output) with `\` (OS paths); both spellings of the same
 * folder must match or every entry is silently dropped as "outside".
 */
export function normalizeWorkspacePath(
  repositoryRoot: string,
  workspaceRoot: string,
  repoPath: string,
  platform: string = process.platform,
): string | undefined {
  const pathApi = platform === 'win32' ? win32 : posix;
  const cleanRepoPath = repoPath.replace(/\r$/, '');
  const absolute = pathApi.isAbsolute(cleanRepoPath)
    ? cleanRepoPath
    : pathApi.join(repositoryRoot, cleanRepoPath);
  let relativePath = pathApi.relative(workspaceRoot, absolute).replaceAll('\\', '/');
  if (
    platform === 'win32' &&
    (relativePath.startsWith('../') || relativePath === '..' || pathApi.isAbsolute(relativePath))
  ) {
    // relative() is case-sensitive about drive/segment casing in some Node
    // versions; retry with both sides lowercased and keep the original
    // casing of the tail segments.
    const workspaceNorm = workspaceRoot.replaceAll('\\', '/').replace(/\/$/, '');
    const absoluteNorm = absolute.replaceAll('\\', '/');
    if (absoluteNorm.toLowerCase().startsWith(`${workspaceNorm.toLowerCase()}/`))
      relativePath = absoluteNorm.slice(workspaceNorm.length + 1);
  }
  if (
    !relativePath ||
    relativePath === '..' ||
    relativePath.startsWith('../') ||
    pathApi.isAbsolute(relativePath)
  )
    return undefined;
  return relativePath;
}

/**
 * Path spec for the committed version of a workspace file, relative to the
 * workspace directory git runs in (`HEAD:./<path>`). Building the spec from
 * the workspace-relative path avoids relativizing the workspace against the
 * canonical repository root: on Windows the workspace may carry an 8.3 short
 * name (`C:\Users\RUNNER~1\...`) while the canonical root uses the long name,
 * and a lexical relative() between those spellings yields `../../...`, which
 * `git show` rejects. Returns undefined for paths that escape the workspace.
 */
export function headPathSpec(workspacePath: string): string | undefined {
  const normalized = workspacePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return undefined;
  if (normalized.split('/').some((segment) => segment === '..' || segment === '')) return undefined;
  return `HEAD:./${normalized}`;
}

/**
 * Builds a whole-file diff for one repository path: the committed version from
 * HEAD against the current file on disk. Untracked files report an empty
 * before-content so the normal review flow can create them.
 */
export async function readGitFileDiff(
  workspaceRoot: string,
  workspacePath: string,
): Promise<GitFileDiff | undefined> {
  const status = await readGitStatus(workspaceRoot);
  if (!status.available || !status.repositoryRoot) return undefined;
  const entry = status.entries.find((candidate) => candidate.path === workspacePath);
  if (!entry || entry.protected) return undefined;
  let before = '';
  if (entry.status !== 'untracked' && entry.status !== 'added') {
    // A renamed file's committed content lives under its original path.
    const spec = headPathSpec(entry.originalPath ?? entry.path);
    if (!spec) return undefined;
    try {
      before = await git(workspaceRoot, ['show', spec]);
    } catch {
      // The file is tracked, so HEAD must hold it; report no diff instead of
      // a misleading empty before-content that looks like a new file.
      return undefined;
    }
  }
  const after =
    entry.status === 'deleted' ? '' : await readWorkspaceFileIfExists(workspaceRoot, workspacePath);
  if (after === null) return undefined;
  return {
    path: workspacePath,
    status: entry.status,
    diff: {
      path: workspacePath,
      before,
      after,
      isNew: entry.status === 'untracked' || entry.status === 'added',
    },
  };
}

/**
 * Validates a workspace-relative path for a git write operation. Returns the
 * normalized forward-slash path, or undefined when it is empty, absolute, a
 * drive path, or escapes the workspace via `..`.
 */
export function validateGitWritePath(path: string): string | undefined {
  if (!path || path.includes('\0')) return undefined;
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return undefined;
  if (normalized.split('/').some((segment) => segment === '..' || segment === '')) return undefined;
  return normalized;
}

async function requireStatus(workspaceRoot: string): Promise<GitSnapshot> {
  const status = await readGitStatus(workspaceRoot);
  if (!status.available) throw new Error(status.message ?? 'This folder is not a Git repository.');
  return status;
}

function checkedEntries(
  status: GitSnapshot,
  paths: string[],
  action: 'stage' | 'unstage',
): GitStatusEntry[] {
  if (paths.length === 0) throw new Error(`No files selected to ${action}.`);
  const entries: GitStatusEntry[] = [];
  for (const raw of paths) {
    const path = validateGitWritePath(raw);
    if (!path) throw new Error(`Refusing to ${action} a path outside the workspace: ${raw}`);
    const entry = status.entries.find((candidate) => candidate.path === path);
    // Only paths git itself reports (ignore rules already applied) may be
    // written; an ignored or unknown path is refused, never force-added.
    if (!entry)
      throw new Error(`Refusing to ${action} ${path}: not a changed file in this workspace.`);
    if (entry.status === 'conflicted')
      throw new Error(`Refusing to ${action} ${path}: resolve the merge conflict first.`);
    if (action === 'stage' && entry.protected)
      throw new Error(
        `Refusing to stage protected file ${path} (secret/credential/build path). Stage it outside Zap only if you are certain.`,
      );
    entries.push(entry);
  }
  return entries;
}

function pathspecs(entries: GitStatusEntry[]): string[] {
  const specs: string[] = [];
  for (const entry of entries) {
    specs.push(entry.path);
    // Staging/unstaging a rename must move both sides or git records a copy
    // plus a dangling deletion.
    if (entry.originalPath) {
      const original = validateGitWritePath(entry.originalPath);
      if (original && original !== entry.path) specs.push(original);
    }
  }
  return specs;
}

/**
 * Stages the given changed files (`git add -- <paths>`, argument array, no
 * shell). Protected paths and paths git does not report as changed (ignored
 * files included) are refused. Returns the refreshed status.
 */
export async function stageGitPaths(workspaceRoot: string, paths: string[]): Promise<GitSnapshot> {
  const status = await requireStatus(workspaceRoot);
  const entries = checkedEntries(status, paths, 'stage');
  try {
    await git(workspaceRoot, ['add', '--', ...pathspecs(entries)]);
  } catch (error) {
    throw new Error(`git add failed: ${gitErrorMessage(error)}`);
  }
  return readGitStatus(workspaceRoot);
}

/**
 * Unstages the given files (`git reset -q -- <paths>`, which also works
 * before the first commit). Unstaging a protected file is allowed — it is
 * the safe direction. Returns the refreshed status.
 */
export async function unstageGitPaths(
  workspaceRoot: string,
  paths: string[],
): Promise<GitSnapshot> {
  const status = await requireStatus(workspaceRoot);
  const entries = checkedEntries(status, paths, 'unstage');
  try {
    await git(workspaceRoot, ['reset', '-q', '--', ...pathspecs(entries)]);
  } catch (error) {
    throw new Error(`git reset failed: ${gitErrorMessage(error)}`);
  }
  return readGitStatus(workspaceRoot);
}

const GIT_COMMIT_TIMEOUT_MS = 120_000;
const MAX_COMMIT_MESSAGE_CHARS = 5_000;

/**
 * Commits exactly what is staged, after the caller's explicit confirmation.
 * `confirmedPaths` is the staged set the user saw in the confirm dialog; if
 * the index changed since, the commit is refused instead of silently
 * committing something else. No amend, no --no-verify (hooks run), no push.
 * A staged protected file refuses the whole commit.
 */
export async function commitGit(
  workspaceRoot: string,
  message: string,
  confirmedPaths: string[],
): Promise<GitCommitResult> {
  const trimmed = message.trim();
  if (!trimmed) throw new Error('Commit message is empty.');
  if (trimmed.length > MAX_COMMIT_MESSAGE_CHARS)
    throw new Error(`Commit message is too long (max ${MAX_COMMIT_MESSAGE_CHARS} characters).`);
  if (trimmed.includes('\0')) throw new Error('Commit message contains a NUL byte.');

  const status = await requireStatus(workspaceRoot);
  const staged = status.entries.filter((entry) => entry.staged);
  if (staged.length === 0) throw new Error('Nothing is staged to commit.');
  const protectedStaged = staged.filter((entry) => entry.protected);
  if (protectedStaged.length > 0)
    throw new Error(
      `Refusing to commit protected file(s): ${protectedStaged.map((entry) => entry.path).join(', ')}. Unstage them first.`,
    );
  const conflicted = staged.filter((entry) => entry.status === 'conflicted');
  if (conflicted.length > 0)
    throw new Error(
      `Refusing to commit with unresolved conflicts: ${conflicted.map((entry) => entry.path).join(', ')}.`,
    );

  const stagedPaths = staged.map((entry) => entry.path).sort();
  const confirmed = confirmedPaths
    .map((path) => validateGitWritePath(path))
    .filter((path): path is string => path !== undefined)
    .sort();
  if (JSON.stringify(stagedPaths) !== JSON.stringify(confirmed))
    throw new Error(
      'Staged files changed since confirmation. Review the staged list and confirm again.',
    );

  try {
    await git(workspaceRoot, ['commit', '-m', trimmed], GIT_COMMIT_TIMEOUT_MS);
  } catch (error) {
    throw new Error(`git commit failed: ${gitErrorMessage(error)}`);
  }
  const commit = (await git(workspaceRoot, ['rev-parse', 'HEAD'])).trim();
  return { commit, summary: trimmed.split(/\r?\n/)[0] ?? trimmed, files: stagedPaths };
}
