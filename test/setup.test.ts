import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { downloadFile } from '../src/download.js';
import { MODEL_CATALOG, recommendCatalogModels } from '../src/modelCatalog.js';
import {
  detectLlamaServer,
  extractRuntimeArchive,
  installLlamaServer,
  safeEntryPath,
  selectRuntimeAsset,
} from '../src/runtimeSetup.js';
import { downloadCatalogModel, readSetupState } from '../src/setup.js';

const GB = 1_000_000_000;

test('recommends a coder model sized for the machine RAM', () => {
  const at8 = recommendCatalogModels(8 * GB);
  assert.equal(at8.find((entry) => entry.recommended)?.model.id, 'qwen2.5-coder-3b-q4_k_m');
  assert.equal(at8.find((entry) => entry.model.id === 'qwen2.5-coder-7b-q4_k_m')?.fit, 'too-large');

  const at16 = recommendCatalogModels(16 * GB);
  assert.equal(at16.find((entry) => entry.recommended)?.model.id, 'qwen2.5-coder-7b-q4_k_m');

  const at4 = recommendCatalogModels(4 * GB);
  assert.equal(at4.find((entry) => entry.recommended)?.model.id, 'qwen2.5-coder-1.5b-q4_k_m');
  assert.equal(at4.find((entry) => entry.recommended)?.fit, 'tight');

  const at2 = recommendCatalogModels(2 * GB);
  assert.equal(
    at2.some((entry) => entry.recommended),
    false,
  );
});

test('catalog entries are complete and point at Hugging Face', () => {
  assert.equal(MODEL_CATALOG.length, 5);
  for (const model of MODEL_CATALOG) {
    assert.match(model.downloadUrl, /^https:\/\/huggingface\.co\//);
    assert.ok(model.downloadUrl.endsWith(model.fileName));
    assert.ok(model.sizeBytes > 0);
    assert.ok(model.recommendedRamBytes >= model.minRamBytes);
    if (model.sha256) assert.match(model.sha256, /^[0-9a-f]{64}$/);
  }
  assert.deepEqual([...new Set(MODEL_CATALOG.map((model) => model.family))].sort(), [
    'DeepSeek',
    'Llama',
    'Qwen',
  ]);
});

async function withServer(
  handler: RequestListener,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('downloads with progress, checksum, and atomic rename', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-download-'));
  const payload = Buffer.alloc(200_000, 7);
  const sha256 = createHash('sha256').update(payload).digest('hex');
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'content-length': payload.length });
      response.end(payload);
    },
    async (baseUrl) => {
      const percents: number[] = [];
      const destination = join(root, 'model.gguf');
      const result = await downloadFile({
        url: `${baseUrl}/model.gguf`,
        destinationPath: destination,
        expectedBytes: payload.length,
        sha256,
        onProgress: (progress) => {
          if (progress.percent !== undefined) percents.push(progress.percent);
        },
      });
      assert.equal(result.bytes, payload.length);
      assert.equal(result.sha256, sha256);
      assert.deepEqual(await readFile(destination), payload);
      assert.equal(percents.at(-1), 100);
      await assert.rejects(() => stat(`${destination}.part`));
      // Existing files are never silently replaced.
      await assert.rejects(
        () => downloadFile({ url: `${baseUrl}/model.gguf`, destinationPath: destination }),
        /already exists/,
      );
    },
  );
});

test('resumes a partial download with a Range request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-resume-'));
  const payload = Buffer.from('0123456789'.repeat(10_000));
  const destination = join(root, 'model.gguf');
  await writeFile(`${destination}.part`, payload.subarray(0, 40_000));
  let sawRange = '';
  await withServer(
    (request, response) => {
      sawRange = request.headers.range ?? '';
      const start = Number(/bytes=(\d+)-/.exec(sawRange)?.[1] ?? 0);
      response.writeHead(206, { 'content-length': payload.length - start });
      response.end(payload.subarray(start));
    },
    async (baseUrl) => {
      const result = await downloadFile({
        url: `${baseUrl}/model.gguf`,
        destinationPath: destination,
        expectedBytes: payload.length,
      });
      assert.equal(sawRange, 'bytes=40000-');
      assert.equal(result.resumedFromBytes, 40_000);
      assert.deepEqual(await readFile(destination), payload);
    },
  );
});

test('restarts when the server ignores Range, and rejects bad checksums and low disk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-restart-'));
  const payload = Buffer.from('full payload here');
  const destination = join(root, 'model.gguf');
  await writeFile(`${destination}.part`, 'stale partial junk that is longer');
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'content-length': payload.length });
      response.end(payload);
    },
    async (baseUrl) => {
      const result = await downloadFile({
        url: `${baseUrl}/model.gguf`,
        destinationPath: destination,
      });
      assert.equal(result.resumedFromBytes, 0);
      assert.deepEqual(await readFile(destination), payload);
    },
  );

  await withServer(
    (_request, response) => response.end(payload),
    async (baseUrl) => {
      const target = join(root, 'bad.gguf');
      await assert.rejects(
        () =>
          downloadFile({
            url: `${baseUrl}/bad.gguf`,
            destinationPath: target,
            sha256: '0'.repeat(64),
          }),
        /SHA-256/,
      );
      await assert.rejects(() => stat(target));
      await assert.rejects(
        () =>
          downloadFile({
            url: `${baseUrl}/bad.gguf`,
            destinationPath: join(root, 'big.gguf'),
            expectedBytes: 10 * GB,
            freeBytes: async () => 1_000,
          }),
        /Not enough disk space/,
      );
    },
  );
});

test('cancelling keeps the partial file for a later resume', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-cancel-'));
  const destination = join(root, 'model.gguf');
  const controller = new AbortController();
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'content-length': 1_000_000 });
      response.write(Buffer.alloc(10_000, 1));
      // Never finish; the client abort must interrupt the pipeline.
    },
    async (baseUrl) => {
      const pending = downloadFile({
        url: `${baseUrl}/model.gguf`,
        destinationPath: destination,
        signal: controller.signal,
        onProgress: (progress) => {
          if (progress.downloadedBytes > 0) controller.abort();
        },
      });
      await assert.rejects(pending);
      const partial = await stat(`${destination}.part`);
      assert.ok(partial.size > 0);
      await assert.rejects(() => stat(destination));
    },
  );
});

function ggufFixture(): Buffer {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0x46554747, 0);
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(1n, 8);
  header.writeBigUInt64LE(1n, 16);
  const key = Buffer.from('general.architecture', 'utf8');
  const keyLength = Buffer.alloc(8);
  keyLength.writeBigUInt64LE(BigInt(key.length), 0);
  const type = Buffer.alloc(4);
  type.writeUInt32LE(8, 0);
  const value = Buffer.from('qwen2', 'utf8');
  const valueLength = Buffer.alloc(8);
  valueLength.writeBigUInt64LE(BigInt(value.length), 0);
  return Buffer.concat([header, keyLength, key, type, valueLength, value]);
}

test('catalog download validates the GGUF header and reports setup state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-catalog-'));
  const modelsDirectory = join(root, 'Models');
  const fixture = ggufFixture();
  const fetchImpl = (async () =>
    new Response(new Uint8Array(fixture), {
      status: 200,
      headers: { 'content-length': String(fixture.length) },
    })) as typeof fetch;
  // The 7B entry has no verified checksum, so header validation is the gate.
  const result = await downloadCatalogModel('qwen2.5-coder-7b-q4_k_m', {
    modelsDirectory,
    fetchImpl,
  });
  assert.equal(result.bytes, fixture.length);

  const state = await readSetupState({
    modelsDirectory,
    runtimeDirectory: join(root, 'runtime'),
    totalRamBytes: 16 * GB,
  });
  assert.equal(state.catalog.find((entry) => entry.model.id === result.model.id)?.installed, true);
  assert.equal(state.runtime.found, false);

  const badFetch = (async () => new Response('not gguf', { status: 200 })) as typeof fetch;
  await assert.rejects(
    () =>
      downloadCatalogModel('qwen2.5-coder-7b-q4_k_m', {
        modelsDirectory: join(root, 'Other'),
        fetchImpl: badFetch,
      }),
    /not a valid GGUF/,
  );
  await assert.rejects(() => stat(join(root, 'Other', result.model.fileName)));
});

test('selects official llama.cpp assets per platform and refuses unknown ones', () => {
  const assets = [
    { name: 'llama-b9999-bin-win-cpu-x64.zip', downloadUrl: 'https://example.test/win.zip' },
    { name: 'llama-b9999-bin-win-vulkan-x64.zip', downloadUrl: 'https://example.test/vk.zip' },
    { name: 'llama-b9999-bin-ubuntu-x64.tar.gz', downloadUrl: 'https://example.test/u.tgz' },
    { name: 'llama-b9999-bin-macos-arm64.tar.gz', downloadUrl: 'https://example.test/m.tgz' },
    { name: 'cudart-llama-bin-win-cuda-12.4-x64.zip', downloadUrl: 'https://example.test/c.zip' },
  ];
  assert.equal(selectRuntimeAsset(assets, 'win32', 'x64')?.name, assets[0]?.name);
  assert.equal(selectRuntimeAsset(assets, 'linux', 'x64')?.name, assets[2]?.name);
  assert.equal(selectRuntimeAsset(assets, 'darwin', 'arm64')?.name, assets[3]?.name);
  assert.equal(selectRuntimeAsset(assets, 'win32', 'arm64'), undefined);
  assert.equal(selectRuntimeAsset(assets, 'freebsd', 'x64'), undefined);
});

test('archive extraction blocks zip-slip and link entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-extract-'));
  assert.throws(() => safeEntryPath(root, '../evil'), /outside/);
  assert.throws(() => safeEntryPath(root, '/etc/passwd'), /unsafe/);
  assert.throws(() => safeEntryPath(root, 'C:\\evil'), /unsafe/);

  const zipPath = join(root, 'runtime.zip');
  await writeFile(zipPath, buildZip([{ name: '../evil.txt', data: Buffer.from('x') }]));
  await assert.rejects(() => extractRuntimeArchive(zipPath, join(root, 'out')), /outside/);

  const tarPath = join(root, 'runtime.tar.gz');
  await writeFile(
    tarPath,
    gzipSync(buildTar([{ name: 'llama-server', data: Buffer.from('#!/bin/sh\n'), mode: 0o755 }])),
  );
  const written = await extractRuntimeArchive(tarPath, join(root, 'tar-out'));
  assert.equal(written.length, 1);
  if (process.platform !== 'win32') {
    // Windows has no executable bit to assert.
    const info = await stat(written[0] as string);
    assert.ok((info.mode & 0o111) !== 0, 'llama-server must be executable after extraction');
  }

  // A Windows zip extracts by content, whatever the file is named, and an
  // NTFS alternate-data-stream entry name is refused.
  const disguisedPath = join(root, 'runtime-download.bin');
  await writeFile(
    disguisedPath,
    buildZip([{ name: 'llama-server.exe', data: Buffer.from('MZ fake') }]),
  );
  const extracted = await extractRuntimeArchive(disguisedPath, join(root, 'zip-out'));
  assert.equal(extracted.length, 1);
  assert.ok(extracted[0]?.endsWith('llama-server.exe'));
  assert.equal(await readFile(extracted[0] as string, 'utf8'), 'MZ fake');

  // Official tarballs symlink libllama-common.so -> .so.<build>: internal
  // relative links extract, escaping links refuse.
  const linkTarPath = join(root, 'links.tar.gz');
  await writeFile(
    linkTarPath,
    gzipSync(
      buildTar([
        { name: 'llama-b1/libllama.so.1', data: Buffer.from('lib'), mode: 0o644 },
        {
          name: 'llama-b1/libllama.so',
          data: Buffer.alloc(0),
          mode: 0o777,
          type: '2',
          link: 'libllama.so.1',
        },
      ]),
    ),
  );
  const linkWritten = await extractRuntimeArchive(linkTarPath, join(root, 'link-out'));
  assert.equal(linkWritten.length, 2);
  assert.equal(await readFile(join(root, 'link-out', 'llama-b1', 'libllama.so'), 'utf8'), 'lib');
  const evilTarPath = join(root, 'evil-links.tar.gz');
  await writeFile(
    evilTarPath,
    gzipSync(
      buildTar([
        {
          name: 'llama-b1/evil.so',
          data: Buffer.alloc(0),
          mode: 0o777,
          type: '2',
          link: '../../etc/passwd',
        },
      ]),
    ),
  );
  await assert.rejects(
    () => extractRuntimeArchive(evilTarPath, join(root, 'evil-out')),
    /outside the install folder/,
  );

  const adsPath = join(root, 'ads.zip');
  await writeFile(adsPath, buildZip([{ name: 'llama-server.exe:hidden', data: Buffer.from('x') }]));
  await assert.rejects(() => extractRuntimeArchive(adsPath, join(root, 'ads-out')), /unsafe/);
});

test('detects an installed runtime and installs from official releases only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-runtime-'));
  const runtimeDirectory = join(root, 'runtime');
  const missing = await detectLlamaServer({
    runtimeDirectory,
    platform: 'linux',
    arch: 'x64',
    env: { PATH: '' },
  });
  assert.equal(missing.found, false);
  assert.equal(missing.installable, true);

  const archive = gzipSync(
    buildTar([
      { name: 'build/bin/llama-server', data: Buffer.from('#!/bin/sh\n'), mode: 0o755 },
      { name: 'build/bin/libggml.so', data: Buffer.from('lib'), mode: 0o644 },
    ]),
  );
  const assetName = 'llama-b9999-bin-ubuntu-x64.tar.gz';
  const digest = createHash('sha256').update(archive).digest('hex');
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('api.github.com')) {
      // Real upstream shape (2026-12-17): the newest release can be a
      // versioned announcement with no binaries; the b-build after it
      // carries them. The installer must skip the announcement.
      return Response.json([
        { tag_name: 'v9.9.9', assets: [{ name: 'nightly-tag.txt', browser_download_url: 'x' }] },
        {
          tag_name: 'b9999',
          assets: [
            {
              name: assetName,
              browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/b9999/${assetName}`,
              size: archive.length,
              digest: `sha256:${digest}`,
            },
          ],
        },
      ]);
    }
    return new Response(new Uint8Array(archive), {
      status: 200,
      headers: { 'content-length': String(archive.length) },
    });
  }) as typeof fetch;

  const installed = await installLlamaServer({
    runtimeDirectory,
    platform: 'linux',
    arch: 'x64',
    fetchImpl,
  });
  assert.equal(installed.releaseTag, 'b9999');
  assert.equal(installed.status.found, true);
  assert.equal(installed.status.source, 'installed');
  assert.ok(installed.status.path?.endsWith('llama-server'));

  const detected = await detectLlamaServer({
    runtimeDirectory,
    platform: 'linux',
    arch: 'x64',
    env: { PATH: '' },
  });
  assert.equal(detected.path, installed.status.path);
});

test('detects an extracted windows llama-server.exe without an executable bit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zap-runtime-win-'));
  const runtimeDirectory = join(root, 'runtime');
  const archivePath = join(root, 'llama-b9999-bin-win-cpu-x64.zip');
  await writeFile(
    archivePath,
    buildZip([
      { name: 'llama-server.exe', data: Buffer.from('MZ fake') },
      { name: 'ggml.dll', data: Buffer.from('dll') },
    ]),
  );
  await extractRuntimeArchive(archivePath, runtimeDirectory);
  const detected = await detectLlamaServer({
    runtimeDirectory,
    platform: 'win32',
    arch: 'x64',
    env: { PATH: '' },
  });
  assert.equal(detected.found, true);
  assert.equal(detected.source, 'installed');
  assert.ok(detected.path?.endsWith('llama-server.exe'));
});

function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function buildTar(
  entries: Array<{ name: string; data: Buffer; mode: number; type?: string; link?: string }>,
): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, 'utf8');
    header.write(entry.mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'utf8');
    header.write(entry.data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
    header.write(entry.type ?? '0', 156, 1, 'utf8');
    if (entry.link) header.write(entry.link, 157, 100, 'utf8');
    header.write('ustar\0', 257, 6, 'utf8');
    parts.push(header, entry.data);
    const padding = (512 - (entry.data.length % 512)) % 512;
    if (padding) parts.push(Buffer.alloc(padding));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
