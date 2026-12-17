# @file mentions and /slash commands

The prompt box (Ask, Build, and Agent) understands two kinds of syntax.

## @file mentions

Type `@` and pick a project file from the fuzzy picker (arrow keys + Enter,
Tab, mouse click, Esc to dismiss). The inserted `@path` token force-includes
that file in the model context:

- Mentioned files come right after the selected file, before smart-context
  picks, and are deduplicated against both.
- They count against the same estimated-token budget as smart-context files,
  so mentioning a large file leaves less room for auto-ranked files.
- Paths with spaces use quotes: `@"docs/my notes.md"`. The picker inserts
  this form automatically.
- Mentioned files show as removable chips above the prompt and as
  `@ mentioned` in the Smart context panel.

Protected paths can never be mentioned: environment files, credentials,
private keys, `node_modules`, build output, `.git`, and other secret-bearing
paths are refused with the reason shown in the chip and the Smart context
panel. Human-owned project config (`ZAP.md`, `.zapignore`) and binary files
are refused too. A mention of a file that is not in the indexed project is
reported as not found instead of being silently dropped.

## /slash commands

At the very start of the prompt, `/` opens a command picker:

| Command     | What it asks for                                              |
| ----------- | ------------------------------------------------------------- |
| `/explain`  | Step-by-step explanation of the selected file                 |
| `/fix`      | Root-cause analysis and the smallest correct fix              |
| `/test`     | Tests for the selected file in the project's existing style   |
| `/refactor` | Behaviour-preserving refactor for clarity                     |
| `/docs`     | Documentation for the selected file with examples and caveats |

Text after the command becomes the focus of the request, and `@file` mentions
after the command still force-include those files — for example
`/fix @src/auth.ts token refresh loops forever`. An unknown command such as
`/deploy` is reported with the available list and nothing is sent.
