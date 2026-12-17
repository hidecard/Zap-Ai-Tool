# Smart context and the repo map

Zap ranks project files for every prompt instead of sending only the selected
file (Ask), a path-name guess (Build), or the first indexed paths (Agent).

## How it works

1. **Index.** When a workspace is open, Zap builds a repo index from the
   already ignore-filtered workspace file list: per file it records the
   language, declared symbols (functions, methods, classes, interfaces, types,
   constants, modules) with line numbers, and imports. The index is cached per
   workspace and invalidated automatically when any indexed file's size or
   modification time changes, or when files are added or removed.
2. **Rank.** The prompt is tokenized (camelCase, snake_case, and paths are
   split; stop words dropped) and files are scored with BM25 over weighted
   path, symbol, import, and content tokens. Small deterministic boosts apply
   to files the selected file imports, files that import the selected file,
   same-folder files that already match, and test files when the request asks
   for tests.
3. **Select.** The selected file is always first. Related files must score
   above zero and fit the related-file token budget (about 6,000 estimated
   tokens, at most six files total). Build still caps each related file at
   12 KB of content and 24 KB in total; Ask caps related content at 12 KB.
4. **Show.** The Smart context panel lists the files that will be sent, their
   score, why they matched (terms, symbols, import relationship), and lets you
   remove a file before sending. Removed files stay out until you restore
   them or switch project/selected file.
5. **Send.** Ask and Build include a compact repo map (top symbols per
   selected file) plus the selected and related file contents. Agent receives
   the repo map and the ranked paths first in its indexed-file list.

## Safety

- Protected paths never enter the index or model context: secrets and
  credential files (`.env*`, `credentials.json`, private keys), dependency and
  build folders (`node_modules`, `dist`, `build`, `target`), repository
  metadata (`.git`), backups, binary files, and the human-owned project
  config (`ZAP.md`, `.zapignore` — instructions are sent separately).
- `.zapignore` patterns and the indexed-entry limit in Settings apply before
  indexing, exactly as they do for the workspace tree.
- Indexing is bounded: at most the configured entry limit of files, 256 KB
  read per file, and 32 MB read in total. Larger files are indexed by path
  only. The panel reports the indexed count; truncation is reported to the
  renderer with the preview.

## Limits (honest)

- Symbol extraction is line/regex based, not a full parser. It covers
  TypeScript/JavaScript, Python, Go, Rust, Java/C#, C/C++, PHP, Ruby, and
  Dart declarations reliably for ordinary formatting, but macros, generated
  code, and unusual multi-line signatures can be missed. A missed symbol only
  weakens ranking; file content tokens still match.
- BM25 is lexical, not semantic: a prompt that uses different words than the
  code ("login" vs `authenticateUser`) ranks by the words that do overlap,
  plus path and import signals. There are no embeddings and no network calls.
- Ranking quality with a real model has not been measured yet; the unit tests
  prove deterministic selection on fixtures, not better answers.
- `npm run benchmark` reports repo index build and smart-context query time
  on a generated 400-file project.
