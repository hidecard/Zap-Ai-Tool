/**
 * Curated one-click model catalog.
 *
 * Every entry points at a public Hugging Face GGUF file. Sizes and SHA-256
 * values were read from the source repositories' file listings on
 * 2026-12-17; where a checksum could not be verified from the source it is
 * omitted and the download is validated by GGUF header inspection instead
 * (see `downloadCatalogModel`). Qwen 1.5B, DeepSeek 1.5B, and Llama 3.2
 * 3B entries were verified with real files on 2026-12-17
 * (docs/model-compatibility.md); Qwen 3B/7B are not yet tested.
 */
export interface CatalogModel {
  id: string;
  name: string;
  family: 'Qwen' | 'DeepSeek' | 'Llama';
  /** True for models tuned specifically for coding. */
  coder: boolean;
  parameters: string;
  quantization: string;
  fileName: string;
  /** Hugging Face repository the file is downloaded from. */
  repository: string;
  downloadUrl: string;
  /** Exact file size when verified, otherwise the source's rounded size. */
  sizeBytes: number;
  sizeIsExact: boolean;
  sha256?: string;
  /** Minimum total system RAM for a usable 4K-context session. */
  minRamBytes: number;
  /** Total system RAM where the model runs comfortably alongside an IDE. */
  recommendedRamBytes: number;
  contextLength: number;
  license: string;
  note: string;
}

const GB = 1_000_000_000;

function hf(repository: string, fileName: string): string {
  return `https://huggingface.co/${repository}/resolve/main/${fileName}`;
}

export const MODEL_CATALOG: CatalogModel[] = [
  {
    id: 'qwen2.5-coder-1.5b-q4_k_m',
    name: 'Qwen2.5 Coder 1.5B Instruct',
    family: 'Qwen',
    coder: true,
    parameters: '1.5B',
    quantization: 'Q4_K_M',
    fileName: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf',
    repository: 'Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF',
    downloadUrl: hf(
      'Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF',
      'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf',
    ),
    sizeBytes: 1_117_320_768,
    sizeIsExact: true,
    sha256: 'cc324af070c2ecbfd324a30884d2f951a7ff756aba85cb811a6ec436933bb046',
    minRamBytes: 4 * GB,
    recommendedRamBytes: 8 * GB,
    contextLength: 32768,
    license: 'Apache-2.0',
    note: 'Fastest coder option for low-RAM machines.',
  },
  {
    id: 'deepseek-r1-distill-qwen-1.5b-q4_k_m',
    name: 'DeepSeek R1 Distill Qwen 1.5B',
    family: 'DeepSeek',
    coder: false,
    parameters: '1.5B',
    quantization: 'Q4_K_M',
    fileName: 'DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf',
    repository: 'unsloth/DeepSeek-R1-Distill-Qwen-1.5B-GGUF',
    downloadUrl: hf(
      'unsloth/DeepSeek-R1-Distill-Qwen-1.5B-GGUF',
      'DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf',
    ),
    sizeBytes: 1_117_321_312,
    sizeIsExact: true,
    sha256: 'f3bdf9cf31dee4b57ae4e455a1cb0d01b5c2c1b50d72d3112141c195506c2840',
    minRamBytes: 4 * GB,
    recommendedRamBytes: 8 * GB,
    contextLength: 131072,
    license: 'MIT (base model)',
    note: 'Reasoning model; answers are slower and more verbose than a coder model.',
  },
  {
    id: 'qwen2.5-coder-3b-q4_k_m',
    name: 'Qwen2.5 Coder 3B Instruct',
    family: 'Qwen',
    coder: true,
    parameters: '3B',
    quantization: 'Q4_K_M',
    fileName: 'qwen2.5-coder-3b-instruct-q4_k_m.gguf',
    repository: 'Qwen/Qwen2.5-Coder-3B-Instruct-GGUF',
    downloadUrl: hf('Qwen/Qwen2.5-Coder-3B-Instruct-GGUF', 'qwen2.5-coder-3b-instruct-q4_k_m.gguf'),
    sizeBytes: 2_104_932_800,
    sizeIsExact: true,
    sha256: '724fb256bec1ff062b2f65e4569e871ad2e95ab2a3989723d1769c54294730b7',
    minRamBytes: 6 * GB,
    recommendedRamBytes: 8 * GB,
    contextLength: 32768,
    license: 'Apache-2.0',
    note: 'Best balance for an 8 GB machine.',
  },
  {
    id: 'llama-3.2-3b-q4_k_m',
    name: 'Llama 3.2 3B Instruct',
    family: 'Llama',
    coder: false,
    parameters: '3B',
    quantization: 'Q4_K_M',
    fileName: 'Llama-3.2-3B-Instruct-Q4_K_M.gguf',
    repository: 'bartowski/Llama-3.2-3B-Instruct-GGUF',
    downloadUrl: hf('bartowski/Llama-3.2-3B-Instruct-GGUF', 'Llama-3.2-3B-Instruct-Q4_K_M.gguf'),
    sizeBytes: 2_019_377_696,
    sizeIsExact: true,
    sha256: '6c1a2b41161032677be168d354123594c0e6e67d2b9227c84f296ad037c728ff',
    minRamBytes: 6 * GB,
    recommendedRamBytes: 8 * GB,
    contextLength: 131072,
    license: 'Llama 3.2 Community License',
    note: 'General-purpose model; weaker at code than the Qwen Coder entries.',
  },
  {
    id: 'qwen2.5-coder-7b-q4_k_m',
    name: 'Qwen2.5 Coder 7B Instruct',
    family: 'Qwen',
    coder: true,
    parameters: '7B',
    quantization: 'Q4_K_M',
    fileName: 'Qwen2.5.1-Coder-7B-Instruct-Q4_K_M.gguf',
    repository: 'bartowski/Qwen2.5.1-Coder-7B-Instruct-GGUF',
    downloadUrl: hf(
      'bartowski/Qwen2.5.1-Coder-7B-Instruct-GGUF',
      'Qwen2.5.1-Coder-7B-Instruct-Q4_K_M.gguf',
    ),
    // Source lists a rounded 4.68 GB and no checksum we could verify, so the
    // download is checked by GGUF header inspection instead of a hash.
    sizeBytes: 4_680_000_000,
    sizeIsExact: false,
    minRamBytes: 10 * GB,
    recommendedRamBytes: 16 * GB,
    contextLength: 131072,
    license: 'Apache-2.0',
    note: 'Strongest coder option here; needs a 16 GB machine to stay comfortable.',
  },
];

export type RamFit = 'fits' | 'tight' | 'too-large';

export interface CatalogRecommendation {
  model: CatalogModel;
  fit: RamFit;
  recommended: boolean;
}

/**
 * Ranks the catalog for a machine with `totalRamBytes` of RAM.
 * Coder models that fit comfortably win; the single best one is flagged
 * `recommended`. Pure function so the policy is unit-testable.
 */
export function recommendCatalogModels(
  totalRamBytes: number,
  catalog: CatalogModel[] = MODEL_CATALOG,
): CatalogRecommendation[] {
  const fitFor = (model: CatalogModel): RamFit => {
    if (totalRamBytes >= model.recommendedRamBytes) return 'fits';
    if (totalRamBytes >= model.minRamBytes) return 'tight';
    return 'too-large';
  };
  const ranked = catalog
    .map((model) => ({ model, fit: fitFor(model), recommended: false }))
    .sort((left, right) => {
      const fitRank = { fits: 0, tight: 1, 'too-large': 2 } as const;
      if (fitRank[left.fit] !== fitRank[right.fit]) return fitRank[left.fit] - fitRank[right.fit];
      if (left.model.coder !== right.model.coder) return left.model.coder ? -1 : 1;
      // Within a fit band prefer the largest model that still fits, but the
      // smallest when everything is too large (least-bad download).
      return left.fit === 'too-large'
        ? left.model.sizeBytes - right.model.sizeBytes
        : right.model.sizeBytes - left.model.sizeBytes;
    });
  const best = ranked.find((entry) => entry.fit !== 'too-large' && entry.model.coder);
  if (best) best.recommended = true;
  return ranked;
}

export function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(0)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(0)} KB`;
  return `${bytes} B`;
}
