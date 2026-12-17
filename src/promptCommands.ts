import { isProjectConfigPath, isProtectedWorkspacePath } from './pathSafety.js';
import { isIndexablePath } from './repoMap.js';

/**
 * Prompt syntax: `@file` mentions and `/slash` commands.
 *
 * Pure parsing/validation so the renderer (picker + chips), the main process
 * (context preview / Agent), and tests all share one definition. A mention
 * force-includes a workspace file in model context; protected paths (secrets,
 * credentials, dependencies, build output), human-owned project config, and
 * binary files can never be mentioned — the same boundary as smart context.
 */

export interface MentionToken {
  /** Workspace-relative path, forward slashes. */
  path: string;
  /** Exact text in the prompt, e.g. `@src/app.ts` or `@"my file.ts"`. */
  raw: string;
  start: number;
  end: number;
}

export interface RejectedMention {
  path: string;
  reason: string;
}

export interface MentionValidation {
  accepted: string[];
  rejected: RejectedMention[];
}

/**
 * Extracts `@path` and `@"path with spaces"` mentions. The `@` must start a
 * token (start of text or after whitespace) so email-like text is ignored.
 * Unquoted paths stop at whitespace and trailing punctuation `,;:!?)]}`.
 */
export function extractMentions(prompt: string): MentionToken[] {
  const mentions: MentionToken[] = [];
  const pattern = /(^|\s)@(?:"([^"\n]+)"|'([^'\n]+)'|([^\s@]+))/g;
  for (const match of prompt.matchAll(pattern)) {
    const quoted = match[2] ?? match[3];
    let path = (quoted ?? match[4] ?? '').replaceAll('\\', '/');
    let rawLength = (match[0]?.length ?? 0) - (match[1]?.length ?? 0);
    if (!quoted) {
      const trimmed = path.replace(/[,;:!?)\]}]+$/, '');
      rawLength -= path.length - trimmed.length;
      path = trimmed;
    }
    path = path.replace(/^\.\//, '');
    if (!path) continue;
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    mentions.push({
      path,
      raw: prompt.slice(start, start + rawLength),
      start,
      end: start + rawLength,
    });
  }
  return mentions;
}

/** Mention paths in first-seen order, deduplicated. */
export function mentionedPaths(prompt: string): string[] {
  return [...new Set(extractMentions(prompt).map((mention) => mention.path))];
}

/** Removes every mention token for `path` from the prompt, tidying spaces. */
export function removeMention(prompt: string, path: string): string {
  const tokens = extractMentions(prompt).filter((mention) => mention.path === path);
  let result = prompt;
  for (const token of [...tokens].reverse())
    result = result.slice(0, token.start) + result.slice(token.end);
  return result
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trimStart();
}

export function mentionRejectionReason(path: string): string | undefined {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[a-z]:/i.test(normalized))
    return 'Use a path relative to the project root.';
  if (normalized.split('/').some((part) => part === '..'))
    return 'Paths outside the project cannot be mentioned.';
  if (isProtectedWorkspacePath(normalized))
    return 'Protected path (secrets, credentials, dependencies, or build output) — never sent to the model.';
  if (isProjectConfigPath(normalized))
    return 'Project config is human-owned and is already included as instructions.';
  if (!isIndexablePath(normalized)) return 'Binary files cannot be included as context.';
  return undefined;
}

/**
 * Splits mentioned paths into accepted (exists in the workspace and passes
 * the protected-path boundary) and rejected with a plain-language reason.
 * `availablePaths` is the indexed/workspace file list; a protected path is
 * rejected by rule even when it is not in that list.
 */
export function validateMentions(
  paths: string[],
  availablePaths: Iterable<string>,
): MentionValidation {
  const available = new Set([...availablePaths].map((path) => path.replaceAll('\\', '/')));
  const accepted: string[] = [];
  const rejected: RejectedMention[] = [];
  for (const path of [...new Set(paths)]) {
    const reason = mentionRejectionReason(path);
    if (reason) rejected.push({ path, reason });
    else if (!available.has(path))
      rejected.push({ path, reason: 'Not found in the indexed project files.' });
    else accepted.push(path);
  }
  return { accepted, rejected };
}

/** Fuzzy subsequence filter for the @ picker; basename matches rank first. */
export function fuzzyFilterFiles(query: string, paths: string[], limit = 8): string[] {
  const needle = query.toLowerCase();
  const scored: { path: string; score: number }[] = [];
  for (const path of paths) {
    if (mentionRejectionReason(path)) continue;
    if (!needle) {
      scored.push({ path, score: 0 });
      continue;
    }
    const haystack = path.toLowerCase();
    const basename = haystack.split('/').pop() ?? haystack;
    let score = -1;
    if (basename.startsWith(needle)) score = 100 - basename.length;
    else if (basename.includes(needle)) score = 80 - basename.indexOf(needle);
    else if (haystack.includes(needle)) score = 60 - haystack.indexOf(needle);
    else {
      // Subsequence match over the full path.
      let index = 0;
      let gaps = 0;
      for (const char of haystack) {
        if (char === needle[index]) index += 1;
        else if (index > 0 && index < needle.length) gaps += 1;
        if (index === needle.length) break;
      }
      if (index === needle.length) score = 40 - gaps;
    }
    if (score >= 0) scored.push({ path, score });
  }
  return scored
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    .slice(0, limit)
    .map((entry) => entry.path);
}

export interface SlashCommand {
  name: string;
  description: string;
  /** Builds the full request from the text after the command. */
  template: (rest: string, selectedPath?: string) => string;
}

const target = (selectedPath?: string): string =>
  selectedPath ? `the selected file (${selectedPath})` : 'the selected file';

export const SLASH_COMMANDS: SlashCommand[] = [
  {
    name: 'explain',
    description: 'Explain the selected file and mentioned files',
    template: (rest, selectedPath) =>
      `Explain ${target(selectedPath)} step by step: what it does, how the main parts fit together, and anything surprising or risky.${rest ? `\n\nFocus on: ${rest}` : ''}`,
  },
  {
    name: 'fix',
    description: 'Find and fix the issue in the selected file',
    template: (rest, selectedPath) =>
      `Find the bug or failing behaviour in ${target(selectedPath)} and propose the smallest correct fix. Explain the root cause before the change.${rest ? `\n\nReported issue: ${rest}` : ''}`,
  },
  {
    name: 'test',
    description: 'Add tests for the selected file',
    template: (rest, selectedPath) =>
      `Add tests for ${target(selectedPath)} covering the main behaviour, edge cases, and error paths. Follow the project's existing test style and file layout.${rest ? `\n\nCover specifically: ${rest}` : ''}`,
  },
  {
    name: 'refactor',
    description: 'Refactor the selected file without changing behaviour',
    template: (rest, selectedPath) =>
      `Refactor ${target(selectedPath)} for clarity and maintainability without changing its behaviour or public API. Keep the change as small as the improvement allows.${rest ? `\n\nGoal: ${rest}` : ''}`,
  },
  {
    name: 'docs',
    description: 'Write or improve documentation for the selected file',
    template: (rest, selectedPath) =>
      `Write or improve documentation for ${target(selectedPath)}: purpose, public API, usage examples, and important caveats. Match the project's existing documentation style.${rest ? `\n\nDocument specifically: ${rest}` : ''}`,
  },
];

export interface ParsedSlashCommand {
  command?: SlashCommand;
  /** Command name as typed, when the prompt starts with `/word`. */
  name?: string;
  /** Text after the command name (may contain @mentions). */
  rest: string;
  unknown: boolean;
}

/** Parses a slash command only at the very start of the prompt. */
export function parseSlashCommand(prompt: string): ParsedSlashCommand {
  const match = prompt.match(/^\s*\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i);
  if (!match) return { rest: prompt.trim(), unknown: false };
  const name = (match[1] ?? '').toLowerCase();
  const command = SLASH_COMMANDS.find((entry) => entry.name === name);
  return {
    ...(command ? { command } : {}),
    name,
    rest: (match[2] ?? '').trim(),
    unknown: !command,
  };
}

export interface ExpandedPrompt {
  /** Request text to send to the model (template applied, mentions kept). */
  text: string;
  command?: SlashCommand;
  unknownCommand?: string;
  mentions: string[];
}

/**
 * Expands a leading slash command into its template. @mentions anywhere in
 * the prompt (including after the command) are preserved in the text and
 * returned for context inclusion. Unknown commands are reported, not sent.
 */
export function expandPrompt(prompt: string, selectedPath?: string): ExpandedPrompt {
  const parsed = parseSlashCommand(prompt);
  const mentions = mentionedPaths(prompt);
  if (parsed.unknown) return { text: prompt.trim(), unknownCommand: parsed.name ?? '', mentions };
  if (!parsed.command) return { text: prompt.trim(), mentions };
  return {
    text: parsed.command.template(parsed.rest, selectedPath),
    command: parsed.command,
    mentions,
  };
}

/** Slash commands matching a partial `/ex` query, for the picker. */
export function filterSlashCommands(query: string): SlashCommand[] {
  const needle = query.toLowerCase().replace(/^\//, '');
  return SLASH_COMMANDS.filter((command) => command.name.startsWith(needle));
}
