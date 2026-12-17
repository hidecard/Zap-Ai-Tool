import { createHash } from 'node:crypto';
import { mkdir, open, rename, stat, statfs, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface DownloadProgress {
  downloadedBytes: number;
  /** Total size when the server (or caller) knows it. */
  totalBytes?: number;
  percent?: number;
}

export interface DownloadOptions {
  url: string;
  destinationPath: string;
  /** Expected size, used for the disk-space precheck and progress. */
  expectedBytes?: number;
  /** When set, the finished file must match this SHA-256 or it is removed. */
  sha256?: string;
  /** Replace an existing destination file. Default: refuse. */
  overwrite?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
  fetchImpl?: typeof fetch;
  /** Free bytes on the destination volume; injectable for tests. */
  freeBytes?: () => Promise<number | undefined>;
}

export interface DownloadResult {
  path: string;
  bytes: number;
  sha256: string;
  resumedFromBytes: number;
}

async function fileSize(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

async function defaultFreeBytes(directory: string): Promise<number | undefined> {
  try {
    const info = await statfs(directory);
    return info.bavail * info.bsize;
  } catch {
    return undefined;
  }
}

/**
 * Downloads `url` to `destinationPath` through a `<destination>.part` file.
 *
 * - A leftover `.part` file resumes with an HTTP Range request when the
 *   server supports it, and restarts cleanly when it does not.
 * - The finished file appears at the destination only via atomic rename,
 *   after the optional SHA-256 check passes.
 * - An existing destination is never replaced unless `overwrite` is set.
 * - Cancellation keeps the `.part` file so the next attempt can resume.
 */
export async function downloadFile(options: DownloadOptions): Promise<DownloadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const partPath = `${options.destinationPath}.part`;
  await mkdir(dirname(options.destinationPath), { recursive: true });

  const existing = await fileSize(options.destinationPath);
  if (existing !== undefined && !options.overwrite)
    throw new Error(
      `File already exists: ${options.destinationPath}. Delete it first or choose replace.`,
    );

  let resumeFrom = (await fileSize(partPath)) ?? 0;
  if (options.expectedBytes !== undefined && resumeFrom > options.expectedBytes) {
    // A stale partial larger than the real file can never become valid.
    await unlink(partPath).catch(() => undefined);
    resumeFrom = 0;
  }

  if (options.expectedBytes !== undefined) {
    const needed = options.expectedBytes - resumeFrom;
    const free = options.freeBytes
      ? await options.freeBytes()
      : await defaultFreeBytes(dirname(options.destinationPath));
    if (free !== undefined && free < needed)
      throw new Error(
        `Not enough disk space: need about ${needed} more bytes but only ${free} are free.`,
      );
  }

  const headers: Record<string, string> = {};
  if (resumeFrom > 0) headers.range = `bytes=${resumeFrom}-`;
  const response = await fetchImpl(options.url, {
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok && response.status !== 206)
    throw new Error(`Download failed (HTTP ${response.status}) for ${options.url}`);
  if (!response.body) throw new Error(`Download returned no data for ${options.url}`);

  // 200 to a Range request means the server ignored it: restart from zero.
  const appending = resumeFrom > 0 && response.status === 206;
  const startBytes = appending ? resumeFrom : 0;
  const contentLength = Number(response.headers.get('content-length'));
  const totalBytes =
    options.expectedBytes ??
    (Number.isFinite(contentLength) && contentLength > 0 ? startBytes + contentLength : undefined);

  let downloaded = startBytes;
  const report = (): void => {
    options.onProgress?.({
      downloadedBytes: downloaded,
      ...(totalBytes === undefined
        ? {}
        : { totalBytes, percent: Math.min(100, Math.floor((downloaded / totalBytes) * 100)) }),
    });
  };
  report();

  // Write chunk-by-chunk through a file handle so bytes received before a
  // cancellation are actually on disk for the next resume attempt.
  const handle = await open(partPath, appending ? 'a' : 'w');
  try {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        await handle.write(value);
        downloaded += value.length;
        report();
      }
    }
  } finally {
    await handle.close();
  }

  const finalSize = (await fileSize(partPath)) ?? 0;
  if (options.expectedBytes !== undefined && finalSize !== options.expectedBytes) {
    throw new Error(
      `Download incomplete: got ${finalSize} bytes, expected ${options.expectedBytes}. ` +
        'The partial file was kept so the next attempt can resume.',
    );
  }
  const sha256 = await hashFile(partPath);
  if (options.sha256 && sha256.toLowerCase() !== options.sha256.toLowerCase()) {
    await unlink(partPath).catch(() => undefined);
    throw new Error(
      'Downloaded file failed its SHA-256 checksum and was deleted. Please try again.',
    );
  }
  await rename(partPath, options.destinationPath);
  return {
    path: options.destinationPath,
    bytes: finalSize,
    sha256,
    resumedFromBytes: startBytes,
  };
}
