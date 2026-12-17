import { stat, unlink } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { downloadFile, type DownloadProgress } from './download.js';
import { inspectGguf } from './gguf.js';
import {
  MODEL_CATALOG,
  recommendCatalogModels,
  type CatalogModel,
  type RamFit,
} from './modelCatalog.js';
import { detectLlamaServer, installLlamaServer, type RuntimeStatus } from './runtimeSetup.js';

export interface CatalogEntryState {
  model: CatalogModel;
  fit: RamFit;
  recommended: boolean;
  installed: boolean;
  installedBytes?: number;
  partialBytes?: number;
}

export interface SetupState {
  totalRamBytes: number;
  runtime: RuntimeStatus;
  catalog: CatalogEntryState[];
}

export interface SetupProgress extends DownloadProgress {
  stage: string;
  modelId?: string;
}

async function sizeIfPresent(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

export async function readSetupState(options: {
  modelsDirectory: string;
  runtimeDirectory: string;
  totalRamBytes?: number;
}): Promise<SetupState> {
  const totalRamBytes = options.totalRamBytes ?? totalmem();
  const catalog: CatalogEntryState[] = [];
  for (const entry of recommendCatalogModels(totalRamBytes)) {
    const path = join(options.modelsDirectory, entry.model.fileName);
    const installedBytes = await sizeIfPresent(path);
    const partialBytes = await sizeIfPresent(`${path}.part`);
    catalog.push({
      model: entry.model,
      fit: entry.fit,
      recommended: entry.recommended,
      installed: installedBytes !== undefined,
      ...(installedBytes === undefined ? {} : { installedBytes }),
      ...(partialBytes === undefined ? {} : { partialBytes }),
    });
  }
  return {
    totalRamBytes,
    runtime: await detectLlamaServer({ runtimeDirectory: options.runtimeDirectory }),
    catalog,
  };
}

export interface DownloadCatalogModelOptions {
  modelsDirectory: string;
  /** Replace an existing file with the same name. Default: refuse. */
  overwrite?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: SetupProgress) => void;
  fetchImpl?: typeof fetch;
}

/**
 * Downloads one catalog model into the model folder, then validates it:
 * SHA-256 when the catalog has a verified checksum, and always a GGUF
 * header inspection. An invalid file is deleted, never left selectable.
 */
export async function downloadCatalogModel(
  modelId: string,
  options: DownloadCatalogModelOptions,
): Promise<{ model: CatalogModel; path: string; bytes: number }> {
  const model = MODEL_CATALOG.find((candidate) => candidate.id === modelId);
  if (!model) throw new Error(`Unknown catalog model: ${modelId}`);
  const destinationPath = join(options.modelsDirectory, model.fileName);
  const result = await downloadFile({
    url: model.downloadUrl,
    destinationPath,
    ...(model.sizeIsExact ? { expectedBytes: model.sizeBytes } : {}),
    ...(model.sha256 === undefined ? {} : { sha256: model.sha256 }),
    ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    onProgress: (progress) =>
      options.onProgress?.({
        ...progress,
        modelId: model.id,
        stage: `Downloading ${model.name}…`,
        ...(progress.totalBytes === undefined && !model.sizeIsExact
          ? { totalBytes: model.sizeBytes }
          : {}),
      }),
  });
  const inspection = await inspectGguf(destinationPath);
  if (!inspection.valid) {
    await unlink(destinationPath).catch(() => undefined);
    throw new Error(
      `Downloaded ${model.name} is not a valid GGUF file (${inspection.message ?? 'bad header'}) and was deleted.`,
    );
  }
  return { model, path: destinationPath, bytes: result.bytes };
}

export async function installRuntimeForSetup(options: {
  runtimeDirectory: string;
  signal?: AbortSignal;
  onProgress?: (progress: SetupProgress) => void;
}): Promise<{ runtime: RuntimeStatus; assetName: string; releaseTag: string }> {
  const result = await installLlamaServer(options);
  return { runtime: result.status, assetName: result.assetName, releaseTag: result.releaseTag };
}
