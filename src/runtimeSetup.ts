import {
  access,
  chmod,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { downloadFile, type DownloadProgress } from './download.js';

/**
 * Guided llama-server setup.
 *
 * Detection order: LLAMA_SERVER_PATH, the copy Zap installed into the
 * per-user runtime folder, then PATH. Guided install downloads only from
 * official ggml-org/llama.cpp GitHub releases, verifies the SHA-256 digest
 * GitHub reports for the asset when present, and extracts with zip-slip
 * and symlink protection. The downloaded binary is never executed by the
 * installer itself; it runs only when the user selects a model.
 */

export type RuntimeSource = 'env' | 'installed' | 'path' | 'missing';

export interface RuntimeStatus {
  found: boolean;
  source: RuntimeSource;
  path?: string;
  platform: string;
  arch: string;
  /** True when an official prebuilt asset exists for this platform/arch. */
  installable: boolean;
  message: string;
}

export interface RuntimeAsset {
  name: string;
  downloadUrl: string;
  sizeBytes?: number;
  sha256?: string;
}

// Not /releases/latest: upstream's newest release can be a versioned
// announcement (e.g. v1.2.0, verified 2026-12-17) carrying no binaries,
// while the b<build> releases carry them. Scan the recent releases and
// take the first one that actually has this platform's asset.
const RELEASE_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10';

/**
 * Official release asset pattern per platform/arch, e.g.
 * `llama-b1234-bin-win-cpu-x64.zip`, `llama-b1234-bin-ubuntu-x64.tar.gz`,
 * `llama-b1234-bin-macos-arm64.tar.gz`. CPU builds are chosen deliberately:
 * they run everywhere; GPU builds stay a manual choice.
 */
export function runtimeAssetPattern(
  platform: string,
  arch: string,
): { pattern: RegExp; label: string } | undefined {
  const table: Record<string, { pattern: RegExp; label: string }> = {
    'win32:x64': { pattern: /^llama-b\d+-bin-win-cpu-x64\.zip$/, label: 'Windows x64 (CPU)' },
    'linux:x64': { pattern: /^llama-b\d+-bin-ubuntu-x64\.tar\.gz$/, label: 'Linux x64 (CPU)' },
    'linux:arm64': {
      pattern: /^llama-b\d+-bin-ubuntu-arm64\.tar\.gz$/,
      label: 'Linux arm64 (CPU)',
    },
    'darwin:arm64': {
      pattern: /^llama-b\d+-bin-macos-arm64\.tar\.gz$/,
      label: 'macOS Apple Silicon',
    },
    // No darwin:x64: upstream b-builds no longer publish a macOS Intel
    // asset (checked b13404, 2026-12-17 — arm64 only), so Intel Macs get
    // manual-install guidance instead of a button that always fails.
  };
  return table[`${platform}:${arch}`];
}

export function selectRuntimeAsset(
  assets: RuntimeAsset[],
  platform: string,
  arch: string,
): RuntimeAsset | undefined {
  const wanted = runtimeAssetPattern(platform, arch);
  if (!wanted) return undefined;
  return assets.find((asset) => wanted.pattern.test(asset.name));
}

export function llamaServerFileName(platform: string): string {
  return platform === 'win32' ? 'llama-server.exe' : 'llama-server';
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    // Windows has no executable bit: access(X_OK) there is unreliable for
    // .exe files, so existence as a regular file is the check. POSIX keeps
    // the real X_OK test.
    if (process.platform === 'win32') return true;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findInDirectory(
  directory: string,
  fileName: string,
  depth: number,
): Promise<string | undefined> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isFile() && entry.name === fileName && (await isExecutableFile(path))) return path;
  }
  if (depth <= 0) return undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = await findInDirectory(join(directory, entry.name), fileName, depth - 1);
    if (found) return found;
  }
  return undefined;
}

export interface DetectRuntimeOptions {
  runtimeDirectory: string;
  platform?: string;
  arch?: string;
  env?: NodeJS.ProcessEnv;
}

export async function detectLlamaServer(options: DetectRuntimeOptions): Promise<RuntimeStatus> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const installable = runtimeAssetPattern(platform, arch) !== undefined;
  const base = { platform, arch, installable };

  const fromEnv = env.LLAMA_SERVER_PATH?.trim();
  if (fromEnv && (await isExecutableFile(fromEnv)))
    return {
      ...base,
      found: true,
      source: 'env',
      path: fromEnv,
      message: `Using llama-server from LLAMA_SERVER_PATH.`,
    };

  const installed = await findInDirectory(
    options.runtimeDirectory,
    llamaServerFileName(platform),
    3,
  );
  if (installed)
    return {
      ...base,
      found: true,
      source: 'installed',
      path: installed,
      message: 'Using the llama-server Zap installed for you.',
    };

  const pathValue = env.PATH ?? '';
  for (const directory of pathValue.split(platform === 'win32' ? ';' : ':')) {
    if (!directory) continue;
    const candidate = join(directory, llamaServerFileName(platform));
    if (await isExecutableFile(candidate))
      return {
        ...base,
        found: true,
        source: 'path',
        path: candidate,
        message: 'Using llama-server found on your PATH.',
      };
  }

  return {
    ...base,
    found: false,
    source: 'missing',
    message: installable
      ? 'llama-server is not installed yet. Zap can download the official llama.cpp build for this computer.'
      : `No official llama.cpp prebuilt is known for ${platform}/${arch}. Install llama.cpp manually and set LLAMA_SERVER_PATH, or put llama-server on PATH.`,
  };
}

/** Rejects absolute paths, `..` escapes, and drive-letter tricks. */
export function safeEntryPath(destinationDirectory: string, entryName: string): string {
  const normalized = entryName.replace(/\\/g, '/');
  // A colon anywhere is a drive letter or an NTFS alternate data stream on
  // Windows (`file.txt:hidden`), never a legitimate llama.cpp entry name.
  if (normalized.startsWith('/') || normalized.includes(':'))
    throw new Error(`Refusing unsafe archive entry: ${entryName}`);
  const target = resolve(destinationDirectory, normalized);
  const root = resolve(destinationDirectory);
  if (target !== root && !target.startsWith(root + sep))
    throw new Error(`Refusing archive entry outside the install folder: ${entryName}`);
  return target;
}

interface ArchiveEntry {
  name: string;
  data: Buffer;
  executable: boolean;
  /** Relative symlink target (official tarballs link libllama.so -> .so.N). */
  linkTarget?: string;
}

function readZipEntries(archive: Buffer): ArchiveEntry[] {
  // Locate the End Of Central Directory record.
  let eocd = -1;
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 65_557); offset--) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('Downloaded file is not a valid zip archive.');
  const count = archive.readUInt16LE(eocd + 10);
  let offset = archive.readUInt32LE(eocd + 16);
  const entries: ArchiveEntry[] = [];
  for (let index = 0; index < count; index++) {
    if (archive.readUInt32LE(offset) !== 0x02014b50)
      throw new Error('Downloaded zip archive is corrupt.');
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const externalAttributes = archive.readUInt32LE(offset + 38);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    // Unix file type lives in the high 16 bits. Symlinks (0o120000) are
    // kept only when their target stays inside the install folder
    // (validated at extraction); the link target is the entry data.
    const unixMode = externalAttributes >>> 16;
    const isSymlink = (unixMode & 0o170000) === 0o120000;
    if (archive.readUInt32LE(localOffset) !== 0x04034b50)
      throw new Error('Downloaded zip archive is corrupt.');
    const localNameLength = archive.readUInt16LE(localOffset + 26);
    const localExtraLength = archive.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = archive.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed);
    else throw new Error(`Unsupported zip compression method ${method} for ${name}.`);
    entries.push({
      name,
      data,
      executable: (unixMode & 0o111) !== 0,
      ...(isSymlink ? { linkTarget: data.toString('utf8') } : {}),
    });
  }
  return entries;
}

function readTarGzEntries(archive: Buffer): ArchiveEntry[] {
  const tar = gunzipSync(archive);
  const entries: ArchiveEntry[] = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeText = header.toString('utf8', 124, 136).replace(/\0.*$/, '').trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    const typeFlag = String.fromCharCode(header[156] ?? 48);
    const modeText = header.toString('utf8', 100, 108).replace(/\0.*$/, '').trim();
    const mode = modeText ? Number.parseInt(modeText, 8) : 0;
    offset += 512;
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (typeFlag === '5') continue; // directory
    if (typeFlag === '2' || typeFlag === '1') {
      // Official tarballs symlink libllama-common.so -> .so.<build> etc.
      // Keep the link only if its target resolves inside the install
      // folder (validated at extraction); hard links name a path from the
      // archive root, symlinks are relative to the link's directory.
      const linkName = header.toString('utf8', 157, 257).replace(/\0.*$/, '');
      entries.push({
        name: fullName,
        data: Buffer.alloc(0),
        executable: false,
        linkTarget: typeFlag === '1' ? `/${linkName}` : linkName,
      });
      continue;
    }
    if (typeFlag !== '0' && typeFlag !== '\0') continue;
    entries.push({
      name: fullName,
      data: Buffer.from(data),
      executable: (mode & 0o111) !== 0,
    });
  }
  return entries;
}

/** Extracts a llama.cpp release archive with path-traversal protection. */
export async function extractRuntimeArchive(
  archivePath: string,
  destinationDirectory: string,
): Promise<string[]> {
  const archive = await readFile(archivePath);
  // Decide by magic bytes, not the file name: a renamed or mislabelled
  // download must still extract (or fail as corrupt), never shell out to a
  // system tar/unzip that may not exist on Windows.
  const isZip = archive.length >= 4 && archive.readUInt32LE(0) === 0x04034b50;
  const isGzip = archive.length >= 2 && archive[0] === 0x1f && archive[1] === 0x8b;
  if (!isZip && !isGzip)
    throw new Error('Downloaded file is not a zip or tar.gz archive. Try installing again.');
  const entries = isZip ? readZipEntries(archive) : readTarGzEntries(archive);
  if (entries.length === 0) throw new Error('Downloaded archive contained no files.');
  const written: string[] = [];
  const links: Array<{ target: string; linkTarget: string }> = [];
  for (const entry of entries) {
    const target = safeEntryPath(destinationDirectory, entry.name);
    await mkdir(dirname(target), { recursive: true });
    if (entry.linkTarget !== undefined) {
      links.push({ target, linkTarget: entry.linkTarget });
      continue;
    }
    await writeFile(target, entry.data);
    if (process.platform !== 'win32' && (entry.executable || basename(target).startsWith('llama-')))
      await chmod(target, 0o755).catch(() => undefined);
    written.push(target);
  }
  // Links last, so targets exist; refuse any that escape the folder.
  const root = resolve(destinationDirectory);
  for (const { target, linkTarget } of links) {
    const fromRoot = linkTarget.startsWith('/');
    const relativeTarget = fromRoot ? linkTarget.slice(1) : linkTarget;
    if (!relativeTarget || relativeTarget.includes(':') || relativeTarget.includes('\\'))
      throw new Error(`Refusing unsafe link in archive: ${target} -> ${linkTarget}`);
    const resolved = fromRoot
      ? resolve(root, relativeTarget)
      : resolve(dirname(target), relativeTarget);
    if (resolved !== root && !resolved.startsWith(root + sep))
      throw new Error(`Refusing link outside the install folder: ${target} -> ${linkTarget}`);
    await rm(target, { force: true });
    try {
      // Store the target relative to the link so the folder stays movable.
      await symlink(relative(dirname(target), resolved), target);
    } catch {
      // Windows without Developer Mode cannot create symlinks; a copy of
      // the (already validated, in-folder) target works the same.
      await writeFile(target, await readFile(resolved));
    }
    written.push(target);
  }
  return written;
}

export interface InstallRuntimeOptions {
  runtimeDirectory: string;
  platform?: string;
  arch?: string;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress & { stage: string }) => void;
  fetchImpl?: typeof fetch;
}

export interface InstallRuntimeResult {
  status: RuntimeStatus;
  assetName: string;
  releaseTag: string;
}

/**
 * Downloads the latest official llama.cpp CPU build for this platform into
 * the per-user runtime folder and returns the re-detected status.
 */
export async function installLlamaServer(
  options: InstallRuntimeOptions,
): Promise<InstallRuntimeResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchImpl = options.fetchImpl ?? fetch;
  const wanted = runtimeAssetPattern(platform, arch);
  if (!wanted)
    throw new Error(
      `No official llama.cpp prebuilt is known for ${platform}/${arch}. ` +
        'Install llama.cpp manually and set LLAMA_SERVER_PATH, or put llama-server on PATH.',
    );

  options.onProgress?.({ stage: 'Checking the latest llama.cpp release…', downloadedBytes: 0 });
  const releaseResponse = await fetchImpl(RELEASE_API, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'Zap-Ai-Tool' },
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!releaseResponse.ok)
    throw new Error(
      `Could not read the llama.cpp release list (HTTP ${releaseResponse.status}). ` +
        'Check your internet connection and try again.',
    );
  const releases = (await releaseResponse.json()) as Array<{
    tag_name?: string;
    assets?: Array<{
      name?: string;
      browser_download_url?: string;
      size?: number;
      digest?: string;
    }>;
  }>;
  let release: (typeof releases)[number] | undefined;
  let asset: RuntimeAsset | undefined;
  for (const candidate of Array.isArray(releases) ? releases : []) {
    const assets: RuntimeAsset[] = (candidate.assets ?? [])
      .filter((entry) => entry.name && entry.browser_download_url)
      .map((entry) => ({
        name: entry.name as string,
        downloadUrl: entry.browser_download_url as string,
        ...(typeof entry.size === 'number' ? { sizeBytes: entry.size } : {}),
        ...(entry.digest?.startsWith('sha256:')
          ? { sha256: entry.digest.slice('sha256:'.length) }
          : {}),
      }));
    asset = selectRuntimeAsset(assets, platform, arch);
    if (asset) {
      release = candidate;
      break;
    }
  }
  if (!asset || !release)
    throw new Error(
      `No recent llama.cpp release has a ${wanted.label} download. ` +
        'Install llama.cpp manually and set LLAMA_SERVER_PATH.',
    );
  if (!asset.downloadUrl.startsWith('https://github.com/ggml-org/llama.cpp/releases/download/'))
    throw new Error('Refusing a llama.cpp download that is not from the official releases.');

  await mkdir(options.runtimeDirectory, { recursive: true });
  const archivePath = join(options.runtimeDirectory, asset.name);
  await downloadFile({
    url: asset.downloadUrl,
    destinationPath: archivePath,
    overwrite: true,
    ...(asset.sizeBytes === undefined ? {} : { expectedBytes: asset.sizeBytes }),
    ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
    ...(options.signal ? { signal: options.signal } : {}),
    fetchImpl,
    onProgress: (progress) =>
      options.onProgress?.({ ...progress, stage: `Downloading ${asset.name}…` }),
  });

  options.onProgress?.({ stage: 'Extracting llama-server…', downloadedBytes: 0 });
  const extractDirectory = join(
    options.runtimeDirectory,
    asset.name.replace(/\.(tar\.gz|zip)$/, ''),
  );
  await rm(extractDirectory, { recursive: true, force: true });
  await mkdir(extractDirectory, { recursive: true });
  try {
    await extractRuntimeArchive(archivePath, extractDirectory);
  } finally {
    await rm(archivePath, { force: true });
    await rm(`${archivePath}.part`, { force: true });
  }

  const status = await detectLlamaServer({
    runtimeDirectory: options.runtimeDirectory,
    platform,
    arch,
    // Ignore a stale env override while verifying what we just installed.
    env: { PATH: '' },
  });
  if (!status.found)
    throw new Error('llama.cpp downloaded, but no llama-server executable was found inside it.');
  return { status, assetName: asset.name, releaseTag: release.tag_name ?? 'latest' };
}
