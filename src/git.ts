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
  staged: boolean;
  originalPath?: string;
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

async function git(cwd: string, args: string[]): Promise<string> {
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
    { env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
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
      const status = mapStatus(code);
      let originalPath: string | undefined;
      let target = repoPath;
      if (status === 'renamed') {
        originalPath = fields[index + 1];
        index += 1;
      }
      const workspacePath = normalizeWorkspacePath(repositoryRoot, canonicalWorkspace, target);
      if (!workspacePath || isProtectedWorkspacePath(workspacePath)) continue;
      entries.push({
        path: workspacePath,
        status,
        staged,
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
      message: `git status failed: ${
        error && typeof error === 'object' && 'stderr' in error && error.stderr
          ? String(error.stderr).trim()
          : error instanceof Error
            ? error.message
            : String(error)
      }`,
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
  if (!entry) return undefined;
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
