/**
 * Pure helpers for commit-message suggestions. Shared by the renderer (which
 * asks the model, or falls back locally) and tests. No file contents are ever
 * included — only staged paths and their change kinds.
 */
export interface CommitSuggestionEntry {
  path: string;
  status: string;
}

const VERB: Record<string, string> = {
  added: 'Add',
  untracked: 'Add',
  deleted: 'Remove',
  renamed: 'Rename',
  modified: 'Update',
  typechange: 'Update',
  conflicted: 'Resolve',
};

/** Deterministic local suggestion, used when no model is available. */
export function suggestCommitMessage(entries: CommitSuggestionEntry[]): string {
  if (entries.length === 0) return '';
  const first = entries[0]!;
  const verb = VERB[first.status] ?? 'Update';
  if (entries.length === 1) return `${verb} ${first.path}`;
  return `${verb} ${first.path} and ${entries.length - 1} more file${entries.length > 2 ? 's' : ''}`;
}

/** Prompt asking the model for one subject line from paths/statuses only. */
export function buildCommitSuggestionPrompt(entries: CommitSuggestionEntry[]): string {
  const lines = entries.map((entry) => `- ${entry.status}: ${entry.path}`).join('\n');
  return [
    'Write ONE git commit subject line (max 72 characters, imperative mood, no trailing period) for these staged changes.',
    'Reply with the subject line only, no quotes, no explanation.',
    lines,
  ].join('\n');
}

/** Cleans a model reply into a single usable subject line, or ''. */
export function cleanSuggestedMessage(raw: string): string {
  const line = raw
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return '';
  const cleaned = line
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\.$/, '')
    .trim();
  return cleaned.length > 72 ? `${cleaned.slice(0, 71).trimEnd()}…` : cleaned;
}
