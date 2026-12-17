# Approve-gated Git stage / commit

Source Control can stage, unstage, and commit — always by explicit user
action, never by the model, and never with a push.

## Flow

1. Each changed file has a checkbox. Checking stages the current version
   (`git add -- <path>`); unchecking a fully staged file unstages it
   (`git reset -q -- <path>`, which also works before the first commit). A
   file staged and then edited again shows `STAGED+EDITED`; checking it
   stages the newer version.
2. Write a commit message, or press **Suggest message**. The suggestion asks
   the configured model using only staged paths and change kinds — never file
   contents — and falls back to a deterministic local suggestion when no
   model answers. The text stays fully editable.
3. **Commit** opens a confirmation listing the exact staged files and the
   message. Confirming sends that exact list to the main process, which
   refuses the commit if the index changed since the dialog opened.

## Guardrails

- Protected paths (`.env*`, credentials, private keys, `node_modules`, build
  output, `.git`, …) cannot be staged in Zap and show as `PROTECTED` with no
  diff. If one was staged outside Zap, the panel warns, the commit is
  refused, and unchecking it (unstage) is allowed — that is the safe
  direction.
- Only paths `git status` reports as changed inside the selected workspace
  can be staged or unstaged. Ignored files are never force-added, and
  traversal/absolute/drive paths are refused.
- Merge-conflicted files cannot be staged, unstaged, or committed here;
  resolve the conflict first.
- Commits run your configured hooks (never `--no-verify`), with a 120-second
  timeout and hook stderr shown on failure. There is no amend, no force, and
  no push — pushing stays a deliberate action outside Zap.
- Git runs as an argument array (no shell) with the same environment and
  `safe.directory` handling as status/diff, including `git.exe` on Windows.
