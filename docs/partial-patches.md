# Partial patches (unified diff)

Build and Agent can propose changes as a unified diff instead of whole-file
replacements. Prompts ask the model to prefer the patch form for small or
localized changes, because it generates far fewer tokens and cannot silently
rewrite untouched parts of a file. Whole-file JSON (`{"diffs": [...]}`) is
still accepted for new files and near-total rewrites. Mixing both formats in
one proposal is refused.

Accepted shapes:

```json
{
  "patch": "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n export { a, b };"
}
```

A raw diff, or one fenced as ` ```diff `, is also accepted in Build mode.
In Agent mode the patch rides in the `propose_changes` action's `patch` field.

## Rules (enforced in `src/unifiedDiff.ts`)

- At most 8 files, 32 hunks per file, 64 hunks total, 4,000 patch lines.
- Paths are workspace-relative (`a/`/`b/` prefixes stripped). Absolute,
  traversal, drive-letter, protected (`.env`, credentials, keys,
  `node_modules`, build output, `.git`, backups) and human-owned project
  config (`ZAP.md`, `.zapignore`) paths are refused.
- Context and removed lines must match the current file **exactly**. If line
  numbers have drifted, a unique exact match of the whole hunk block is used;
  zero matches or an ambiguous match rejects the **whole** patch with a clear
  reason — nothing is ever partially applied.
- `--- /dev/null` creates a file (it must not exist), `+++ /dev/null` deletes
  one (every line must be removed). Deletion is a real removal, backed up and
  restorable through the normal Undo/rollback flow; deselecting hunks in
  review turns a deletion back into an ordinary edit.
- Renames are refused with guidance to propose a delete plus a create.
- `\ No newline at end of file` markers and CRLF files round-trip.

A resolved patch becomes ordinary reviewed file diffs, so the existing hunk
review dialog, stale-file checks, transactional apply, backup and rollback
all apply unchanged. In Agent mode a rejected patch is fed back to the model
as a revision reason, so it can re-read the file and try again.
