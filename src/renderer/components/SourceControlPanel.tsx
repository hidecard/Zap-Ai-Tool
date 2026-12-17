import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import type { WorkspaceContext } from '../../domain.js';
import type { GitStatusEntry } from '../../git.js';
import {
  buildCommitSuggestionPrompt,
  cleanSuggestedMessage,
  suggestCommitMessage,
} from '../../commitMessage.js';

export interface SourceControlPanelProps {
  workspace: WorkspaceContext | null;
  previewMode: boolean;
  changedFiles: string[];
  pendingCount: number;
  canUndo: boolean;
  busy: boolean;
  onOpenPending: () => void;
  onOpenGitDiff: (path: string) => void;
  onUndo: () => void;
}

const STATUS_LABEL: Record<GitStatusEntry['status'], string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: 'U',
  conflicted: '!',
  typechange: 'T',
};

export function SourceControlPanel({
  workspace,
  previewMode,
  changedFiles,
  pendingCount,
  canUndo,
  busy,
  onOpenPending,
  onOpenGitDiff,
  onUndo,
}: SourceControlPanelProps): ReactElement {
  const [entries, setEntries] = useState<GitStatusEntry[]>([]);
  const [branch, setBranch] = useState<string | undefined>();
  const [message, setMessage] = useState<string>('');
  const [gitBusy, setGitBusy] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState('');

  const staged = useMemo(() => entries.filter((entry) => entry.staged), [entries]);
  const protectedStaged = staged.filter((entry) => entry.protected);
  const canCommit =
    !previewMode &&
    !!workspace &&
    staged.length > 0 &&
    protectedStaged.length === 0 &&
    commitMessage.trim().length > 0 &&
    !gitBusy &&
    !busy;

  const applySnapshot = useCallback(
    (snapshot: {
      entries: GitStatusEntry[];
      branch?: string;
      available: boolean;
      message?: string;
    }) => {
      setEntries(snapshot.entries);
      setBranch(snapshot.branch);
      setMessage(snapshot.available ? '' : (snapshot.message ?? ''));
    },
    [],
  );

  const refresh = useCallback(async () => {
    if (previewMode || !workspace) {
      setEntries([]);
      setMessage('Open a project to read Git status.');
      return;
    }
    setGitBusy(true);
    try {
      applySnapshot(await window.zap.gitStatus(workspace.rootPath));
    } catch (error) {
      setEntries([]);
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setGitBusy(false);
    }
  }, [previewMode, workspace?.rootPath, applySnapshot]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const toggleStage = async (entry: GitStatusEntry): Promise<void> => {
    if (!workspace || gitBusy) return;
    setGitBusy(true);
    setNotice('');
    try {
      // Fully staged -> unstage. Anything else (unstaged, or staged with
      // newer working-tree edits) -> stage the current version.
      const snapshot =
        entry.staged && !entry.unstaged
          ? await window.zap.gitUnstage(workspace.rootPath, [entry.path])
          : await window.zap.gitStage(workspace.rootPath, [entry.path]);
      applySnapshot(snapshot);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setGitBusy(false);
    }
  };

  const suggest = async (): Promise<void> => {
    if (staged.length === 0) return;
    const local = suggestCommitMessage(staged);
    if (previewMode) {
      setCommitMessage(local);
      return;
    }
    setGitBusy(true);
    try {
      // Only staged paths/statuses go to the model, never file contents.
      const result = await window.zap.complete(buildCommitSuggestionPrompt(staged));
      setCommitMessage(cleanSuggestedMessage(result.content) || local);
    } catch {
      setCommitMessage(local);
    } finally {
      setGitBusy(false);
    }
  };

  const commit = async (): Promise<void> => {
    if (!workspace || !canCommit) return;
    setGitBusy(true);
    setNotice('');
    try {
      const result = await window.zap.gitCommit(
        workspace.rootPath,
        commitMessage.trim(),
        staged.map((entry) => entry.path),
      );
      setConfirming(false);
      setCommitMessage('');
      setNotice(`Committed ${result.commit.slice(0, 7)} · ${result.summary}`);
      await refresh();
    } catch (error) {
      setConfirming(false);
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setGitBusy(false);
    }
  };

  return (
    <div className="utility-panel source-panel">
      <label>SOURCE CONTROL</label>
      {branch && (
        <div className="setting-row">
          <span>Branch</span>
          <b>{branch}</b>
        </div>
      )}
      {pendingCount > 0 && (
        <button className="change-row pending-change" type="button" onClick={onOpenPending}>
          <span>R</span>
          <span>{pendingCount} change(s) awaiting review</span>
          <b>REVIEW</b>
        </button>
      )}
      {changedFiles.map((path) => (
        <div className="change-row" key={`applied-${path}`}>
          <span>M</span>
          <span>{path}</span>
          <b>APPLIED</b>
        </div>
      ))}
      {canUndo && (
        <button className="settings-action" type="button" onClick={onUndo} disabled={busy}>
          Undo last change
        </button>
      )}
      <div className="setting-row">
        <span>Working tree</span>
        <b>
          <button className="settings-action inline" type="button" onClick={() => void refresh()}>
            {gitBusy ? 'Working…' : 'Refresh'}
          </button>
        </b>
      </div>
      {message && <small className="inline-error">{message}</small>}
      {notice && <small className="git-notice">{notice}</small>}
      {protectedStaged.length > 0 && (
        <small className="inline-error">
          Protected file(s) staged outside Zap:{' '}
          {protectedStaged.map((entry) => entry.path).join(', ')}. Unstage them before committing.
        </small>
      )}
      <div className="git-list">
        {entries.map((entry) => (
          <div className="change-row git-row" key={entry.path}>
            <input
              type="checkbox"
              aria-label={`${entry.staged && !entry.unstaged ? 'Unstage' : 'Stage'} ${entry.path}`}
              checked={entry.staged}
              disabled={
                previewMode ||
                gitBusy ||
                busy ||
                entry.status === 'conflicted' ||
                (entry.protected && !entry.staged)
              }
              title={
                entry.protected
                  ? entry.staged
                    ? 'Protected file staged outside Zap — uncheck to unstage'
                    : 'Protected file cannot be staged in Zap'
                  : undefined
              }
              onChange={() => void toggleStage(entry)}
            />
            <span className={entry.status}>{STATUS_LABEL[entry.status]}</span>
            <button
              className="git-path"
              type="button"
              disabled={entry.protected}
              title={entry.protected ? 'Protected file — no diff shown' : 'Open diff'}
              onClick={() => onOpenGitDiff(entry.path)}
            >
              {entry.path}
            </button>
            <b>
              {entry.protected
                ? 'PROTECTED'
                : entry.staged && entry.unstaged
                  ? 'STAGED+EDITED'
                  : entry.staged
                    ? 'STAGED'
                    : 'UNSTAGED'}
            </b>
          </div>
        ))}
        {!previewMode && workspace && entries.length === 0 && !gitBusy && !message && (
          <small>No Git changes in this project.</small>
        )}
      </div>
      {!previewMode && workspace && entries.length > 0 && (
        <div className="git-commit-box">
          <textarea
            aria-label="Commit message"
            placeholder="Commit message"
            value={commitMessage}
            disabled={gitBusy || busy}
            onChange={(event) => setCommitMessage(event.target.value)}
          />
          <div className="git-commit-actions">
            <button
              className="settings-action inline"
              type="button"
              disabled={staged.length === 0 || gitBusy || busy}
              onClick={() => void suggest()}
            >
              Suggest message
            </button>
            <button
              className="settings-action inline"
              type="button"
              disabled={!canCommit}
              onClick={() => setConfirming(true)}
            >
              Commit {staged.length > 0 ? `(${staged.length})` : ''}
            </button>
          </div>
          {confirming && (
            <div className="git-confirm" role="alertdialog" aria-label="Confirm commit">
              <b>Commit these {staged.length} file(s)?</b>
              <ul>
                {staged.map((entry) => (
                  <li key={entry.path}>
                    {STATUS_LABEL[entry.status]} {entry.path}
                  </li>
                ))}
              </ul>
              <p>{commitMessage.trim()}</p>
              <small>Hooks run as configured. Nothing is pushed.</small>
              <div className="git-commit-actions">
                <button
                  className="settings-action inline"
                  type="button"
                  disabled={gitBusy}
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </button>
                <button
                  className="settings-action inline"
                  type="button"
                  disabled={!canCommit}
                  onClick={() => void commit()}
                >
                  Confirm commit
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      <small>
        Stage with the checkbox, then commit after confirming the exact file list. No push.
      </small>
    </div>
  );
}
