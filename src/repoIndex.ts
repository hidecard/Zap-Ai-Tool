import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkspaceFile } from './domain.js';
import { buildRepoIndex, isIndexablePath, type RepoIndex } from './repoMap.js';
import { decodeText } from './textEncoding.js';

export interface RepoIndexBuildResult {
  index: RepoIndex;
  cacheHit: boolean;
  filesRead: number;
  bytesRead: number;
  truncated: boolean;
}

export interface RepoIndexOptions {
  /** Per-file read cap; larger files are indexed by path only. */
  maxFileBytes?: number;
  /** Total content read cap across the workspace. */
  maxTotalBytes?: number;
  /** File-count cap (the workspace indexed-entry limit applies upstream too). */
  maxFiles?: number;
}

const DEFAULT_MAX_FILE_BYTES = 256_000;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const READ_CONCURRENCY = 32;

interface CacheEntry {
  signature: string;
  index: RepoIndex;
  filesRead: number;
  bytesRead: number;
  truncated: boolean;
}

const cache = new Map<string, CacheEntry>();

/** Drops cached indexes (all workspaces, or one root). Used on reindex and in tests. */
export function invalidateRepoIndex(rootPath?: string): void {
  if (rootPath === undefined) cache.clear();
  else cache.delete(rootPath);
}

/**
 * Builds (or reuses) the repo index for a workspace. The cache key is the
 * root plus a signature of path/size/mtime for every indexed file, so any
 * file change, addition, or removal invalidates the cached index. Reads are
 * bounded by file count, per-file size, and total bytes; oversized files are
 * indexed by path only instead of being read.
 */
export async function getRepoIndex(
  rootPath: string,
  workspaceFiles: WorkspaceFile[],
  options: RepoIndexOptions = {},
): Promise<RepoIndexBuildResult> {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxFiles = options.maxFiles ?? 10_000;

  const candidates = workspaceFiles
    .filter((file) => file.kind === 'file' && isIndexablePath(file.relativePath))
    .slice(0, maxFiles);

  const signatures: string[] = [];
  const mtimes = new Map<string, number>();
  for (let start = 0; start < candidates.length; start += READ_CONCURRENCY) {
    const batch = candidates.slice(start, start + READ_CONCURRENCY);
    const stats = await Promise.all(
      batch.map(async (file) => {
        try {
          const metadata = await stat(join(rootPath, file.relativePath));
          return { path: file.relativePath, size: metadata.size, mtimeMs: metadata.mtimeMs };
        } catch {
          return { path: file.relativePath, size: file.sizeBytes, mtimeMs: 0 };
        }
      }),
    );
    for (const entry of stats) {
      mtimes.set(entry.path, entry.mtimeMs);
      signatures.push(`${entry.path}:${entry.size}:${Math.round(entry.mtimeMs)}`);
    }
  }
  const signature = signatures.join('|');
  const cached = cache.get(rootPath);
  if (cached && cached.signature === signature) {
    return {
      index: cached.index,
      cacheHit: true,
      filesRead: cached.filesRead,
      bytesRead: cached.bytesRead,
      truncated: cached.truncated,
    };
  }

  let bytesRead = 0;
  let filesRead = 0;
  let truncated = candidates.length < workspaceFiles.filter((f) => f.kind === 'file').length;
  // Allocate the byte budget in path order first so the cap is deterministic
  // regardless of parallel read completion order.
  const readable = new Set<string>();
  let allocatedBytes = 0;
  for (const file of candidates) {
    if (file.sizeBytes <= maxFileBytes && allocatedBytes + file.sizeBytes <= maxTotalBytes) {
      readable.add(file.relativePath);
      allocatedBytes += file.sizeBytes;
    }
  }
  const inputs: Array<{ path: string; content?: string; sizeBytes: number }> = [];
  for (let start = 0; start < candidates.length; start += READ_CONCURRENCY) {
    const batch = candidates.slice(start, start + READ_CONCURRENCY);
    const loaded = await Promise.all(
      batch.map(async (file) => {
        if (!readable.has(file.relativePath)) {
          return { path: file.relativePath, sizeBytes: file.sizeBytes, skipped: true };
        }
        try {
          const content = decodeText(await readFile(join(rootPath, file.relativePath)));
          return { path: file.relativePath, content, sizeBytes: file.sizeBytes, skipped: false };
        } catch {
          return { path: file.relativePath, sizeBytes: file.sizeBytes, skipped: true };
        }
      }),
    );
    for (const entry of loaded) {
      if (entry.skipped) truncated = true;
      else {
        filesRead += 1;
        bytesRead += entry.sizeBytes;
      }
      inputs.push({
        path: entry.path,
        sizeBytes: entry.sizeBytes,
        ...(entry.content === undefined ? {} : { content: entry.content }),
      });
    }
  }

  const index = buildRepoIndex(inputs);
  cache.set(rootPath, { signature, index, filesRead, bytesRead, truncated });
  return { index, cacheHit: false, filesRead, bytesRead, truncated };
}
