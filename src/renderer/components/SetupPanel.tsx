import { useEffect, useState, type ReactElement } from 'react';
import { formatBytes, recommendCatalogModels } from '../../modelCatalog.js';
import type { SetupProgress, SetupState } from '../../setup.js';

export interface SetupPanelProps {
  previewMode: boolean;
  /** Called after a model or runtime install so the model list refreshes. */
  onSetupChanged: () => Promise<void>;
}

const FIT_LABEL = { fits: 'FITS', tight: 'TIGHT', 'too-large': 'TOO LARGE' } as const;

function previewState(): SetupState {
  const totalRamBytes = 8_000_000_000;
  return {
    totalRamBytes,
    runtime: {
      found: false,
      source: 'missing',
      platform: 'preview',
      arch: 'preview',
      installable: true,
      message:
        'llama-server is not installed yet. Zap can download the official llama.cpp build for this computer.',
    },
    catalog: recommendCatalogModels(totalRamBytes).map((entry) => ({
      model: entry.model,
      fit: entry.fit,
      recommended: entry.recommended,
      installed: false,
    })),
  };
}

/** One-click setup: llama-server runtime plus a RAM-matched model catalog. */
export function SetupPanel({ previewMode, onSetupChanged }: SetupPanelProps): ReactElement {
  const [state, setState] = useState<SetupState | null>(previewMode ? previewState() : null);
  const [progress, setProgress] = useState<SetupProgress | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (previewMode) return;
    let cancelled = false;
    void window.zap
      .getSetupState()
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      });
    const unsubscribe = window.zap.onSetupProgress((event) => setProgress(event));
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [previewMode]);

  const run = async (id: string, action: () => Promise<SetupState>, done: string) => {
    if (previewMode || busyId) return;
    setBusyId(id);
    setError('');
    setNote('');
    setProgress(null);
    try {
      setState(await action());
      setNote(done);
      await onSetupChanged();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(
        /abort/i.test(message)
          ? 'Download cancelled. The partial file was kept, so the next try can resume.'
          : message,
      );
      // Refresh so partial-download state is shown accurately.
      await window.zap
        .getSetupState()
        .then(setState)
        .catch(() => undefined);
    } finally {
      setBusyId(null);
      setProgress(null);
    }
  };

  const runtime = state?.runtime;
  return (
    <div className="setup-panel">
      <div className="setting-row">
        <span>One-click setup</span>
        <b>{state ? `${formatBytes(state.totalRamBytes)} RAM` : '…'}</b>
      </div>
      <small>
        Step 1 installs the official llama.cpp runtime. Step 2 downloads a coder model sized for
        this computer. Nothing is uploaded; downloads come from GitHub and Hugging Face.
      </small>

      <div className="setting-row">
        <span>llama-server runtime</span>
        <b>{runtime ? (runtime.found ? 'READY' : 'MISSING') : '…'}</b>
      </div>
      <small>{runtime?.message ?? 'Checking for llama-server…'}</small>
      {runtime?.path && <small className="path-setting">{runtime.path}</small>}
      {runtime && !runtime.found && runtime.installable && (
        <button
          className="settings-action primary"
          type="button"
          disabled={previewMode || busyId !== null}
          onClick={() =>
            void run(
              'runtime',
              async () => (await window.zap.installRuntime()).state,
              'llama-server installed. Now download a model below.',
            )
          }
        >
          {busyId === 'runtime' ? 'Installing runtime…' : 'Install llama-server (official build)'}
        </button>
      )}
      {runtime && !runtime.found && !runtime.installable && (
        <small>
          Install llama.cpp from the official ggml-org/llama.cpp releases, then set
          LLAMA_SERVER_PATH or put llama-server on PATH and restart Zap.
        </small>
      )}

      <div className="setting-row">
        <span>Model catalog</span>
        <b>GGUF · Q4_K_M</b>
      </div>
      {!state && <small>Loading catalog…</small>}
      {state?.catalog.map((entry) => (
        <div className="catalog-entry" key={entry.model.id}>
          <div className="catalog-head">
            <span>{entry.model.name}</span>
            {entry.recommended && <b className="catalog-badge">RECOMMENDED</b>}
            <b className={`catalog-fit fit-${entry.fit}`}>{FIT_LABEL[entry.fit]}</b>
          </div>
          <small>
            {entry.model.sizeIsExact ? '' : 'about '}
            {formatBytes(entry.model.sizeBytes)} · {entry.model.quantization} ·{' '}
            {entry.model.license} · from {entry.model.repository}
          </small>
          <small>{entry.model.note}</small>
          {entry.installed ? (
            <small className="catalog-installed">
              Downloaded — pick it in the model selector above.
            </small>
          ) : (
            <button
              className="settings-action"
              type="button"
              disabled={previewMode || busyId !== null}
              onClick={() =>
                void run(
                  entry.model.id,
                  async () => (await window.zap.downloadCatalogModel(entry.model.id)).state,
                  `${entry.model.name} downloaded and checked. Pick it in the model selector.`,
                )
              }
            >
              {busyId === entry.model.id
                ? 'Downloading…'
                : entry.partialBytes
                  ? `Resume download (${formatBytes(entry.partialBytes)} saved)`
                  : `Download ${formatBytes(entry.model.sizeBytes)}`}
            </button>
          )}
        </div>
      ))}

      {progress && (
        <div className="setup-progress" aria-live="polite">
          <small>
            {progress.stage}
            {progress.percent !== undefined ? ` ${progress.percent}%` : ''} (
            {formatBytes(progress.downloadedBytes)}
            {progress.totalBytes ? ` of ${formatBytes(progress.totalBytes)}` : ''})
          </small>
          <div className="setup-progress-bar">
            <span style={{ width: `${progress.percent ?? 0}%` }} />
          </div>
          <button
            className="settings-action"
            type="button"
            onClick={() => void window.zap.cancelSetup()}
          >
            Cancel download
          </button>
        </div>
      )}
      {note && <small className="catalog-installed">{note}</small>}
      {error && <small className="inline-error">{error}</small>}
      {previewMode && <small>Preview only — install and download run in the desktop app.</small>}
    </div>
  );
}
