---
name: overleaf
description: Read, review, edit, highlight AI-authored prose in color, and upload plots to Overleaf LaTeX projects using Paid/Self-Hosted Git MCP tools or Free Browser and ZIP workflows.
---

# Overleaf Workflow Skill

Use this skill whenever the user asks to read, compare, edit, review, color-highlight, accept AI edits, or upload plots/figures to Overleaf projects. Always obey the guardrails in `rules/AGENTS.md` (read-only by default, explicit approval before unlocking writes/uploading/pushing, strict credential hygiene, and safe `\aiedit{...}` usage).

## 1. Choose the Right Workflow

Check whether the user has a Git-enabled Overleaf account or wants a Free-plan workflow:

| Scenario | Recommended Mode | Details |
| :--- | :--- | :--- |
| **Paid / Institutional (Overleaf Commons) / Server Pro / Self-Hosted with Git** | **Git MCP (`overleaf-git`)** | Fastest, reliable multi-project reads, exact diffs, plot staging, conflict detection, and automated `\aiedit` linting. |
| **Free `overleaf.com` account (live edits/small checks)** | **Browser subagent** | User signs in natively at `https://www.overleaf.com/project`. See [references/free-workflows.md](references/free-workflows.md). |
| **Free `overleaf.com` account (multi-file refactors or batch plots)** | **Local / ZIP export–import** | User downloads ZIP via **Menu → Download → Source**; edit locally with diffs, then re-upload modified files or ZIP. See [references/free-workflows.md](references/free-workflows.md). |

Never ask for `overleaf_session2` cookies or undocumented APIs. If `overleaf_add_project` fails with `could not read Username for 'https://git.overleaf.com'` (missing token), guide the user to save their `olp_...` Git Authentication Token (from `https://www.overleaf.com/user/settings` → **Git Integration**) into `<PLUGIN_DATA>/credentials.json` (mode `0600`, e.g., `~/.gemini/antigravity/plugin_data/overleaf/credentials.json` via hidden terminal input — never pasted into chat). If Git is unavailable because the user is on a Free account, pivot cleanly to the Browser or ZIP workflow.

## 2. Paid / Self-Hosted Git MCP Workflows

### Reading Across Multiple Projects (Read-Only Safe)

1. List registered projects and modes: `overleaf_list_projects()`.
2. Register a project if missing (always starts `read-only`):
   `overleaf_add_project(alias, urlOrId, mainFile?, authMode?, tokenEnvVar?, aiColor?)`
   - `urlOrId` accepts a full Overleaf project URL, a bare 24-hex project ID, or a custom self-hosted Git URL.
   - `authMode` defaults to `"overleaf-token"` for `https://git.overleaf.com` and `"credential-helper"` for custom hosts.
3. Sync remote changes: `overleaf_pull(alias, strategy?)` (`strategy`: `"abort"` default, or `"stash_and_pull"` when local edits exist).
4. Inspect structure and files:
   - `overleaf_get_structure(alias, mainFile?)` → returns `mainFile`, `figuresDir`, `sections`, `includes`, `bibFiles`.
   - `overleaf_list_files(alias, path?)` → lists repository files (excluding `.git` and `node_modules`).
   - `overleaf_read_file(alias, path, startLine?, endLine?)` → reads UTF-8 text files, optionally sliced by line range.
   - `overleaf_manage_ai_edits(alias, action: "list", path?)` → inspects existing `\aiedit{...}` spans (works in `read-only`).

### Approval-Gated Editing and Pushing

1. Ask explicit user permission before unlocking writes, then run:
   `overleaf_set_mode(alias, mode: "read-write")`
   Remind the user that `read-write` mode persists across sessions until locked back with `overleaf_set_mode(alias, mode: "read-only")`.
2. Apply targeted edits or create files locally (nothing is pushed yet):
   - `overleaf_edit_file(alias, path, oldText, newText, replaceAll?, colorEdits?, color?, autoWrapPlainProse?)`
   - `overleaf_write_file(alias, path, content, colorEdits?, color?, autoWrapPlainProse?)`
3. Check the working tree with `overleaf_diff(alias, path?)`. Show the user the unified text diff, staged binary assets with sizes, untracked files, and your proposed commit message.
4. Only after the user explicitly approves that diff/summary, push:
   `overleaf_push(alias, commitMessage, approvedByUser: true)`
   - To abandon local changes instead, confirm and call `overleaf_discard_changes(alias, path?)`.
5. **Remote drift / conflicts:** If `overleaf_push` reports remote drift or `overleaf_pull` returns `status: "conflict"`, report `conflictedFiles` and `conflictDetails` clearly and help reconcile. Never attempt to force-push.
6. Unregistering a project: `overleaf_remove_project(alias, deleteLocalClone?)` (confirm before setting `deleteLocalClone: true`).

## 3. Plot & Figure Uploading

Supported extensions: `.png`, `.pdf`, `.svg`, `.jpg`, `.jpeg`, `.eps`, `.tikz`, `.csv`. Assets above 10 MB trigger a soft warning; assets above 50 MB are rejected.

### Paid Git MCP
1. Confirm source file, target path, size, and proposed figure block with the user (and unlock `read-write` if needed).
2. Stage the asset:
   `overleaf_upload_asset(alias, sourceLocalPath, destPath?, width?, caption?, label?)`
   - When `destPath` is omitted, the server auto-detects the figures directory from `\graphicspath`, `figures/`, `figs/`, `images/`, or `img/` (defaulting to `figures/`).
   - Returns `destPath`, `sizeBytes`, `warning`, `includegraphics`, `figureSnippet`, and `diff`.
3. When inserting the figure into a `.tex` file, use a standard template. If AI Color Mode is active, place `\aiedit{...}` *inside* `\caption{...}` rather than wrapping the figure environment or `\caption`:

```latex
\begin{figure}[htbp]
  \centering
  \includegraphics[width=\linewidth]{figures/ablation.png}
  \caption{\aiedit{Ablation study comparing baseline and proposed models.}}
  \label{fig:ablation}
\end{figure}
```

   (Drop `\aiedit{...}` when AI Color Mode is off.)
4. Run `overleaf_diff(alias)`, show the summary (asset size + `.tex` diff), and wait for explicit approval before `overleaf_push`.

### Free Browser / ZIP
Follow [references/free-workflows.md](references/free-workflows.md) to stage plots in `<Artifact Directory Path>/browser_sandbox/uploads/<filename>` for Overleaf's Upload dialog, or copy them into the unzipped local figures directory.

## 4. AI Color Mode Lifecycle (`\aiedit{...}`)

Always read [references/ai-color-latex.md](references/ai-color-latex.md) before writing complex colored LaTeX (headings, math, tables, figures, citations, or `xcolor` edge cases).

- **Enable on edit:** Pass `colorEdits: true` (plus optional `color` preset/hex and `autoWrapPlainProse: true` for plain prose) to `overleaf_edit_file` or `overleaf_write_file`. The server lints every `\aiedit{...}` span *before* writing and inserts/updates the sentinel-bounded preamble in the main `.tex` file.
- **Presets:** `blue` (`#1D4ED8`, default), `teal` (`#0F766E`), `purple` (`#7E22CE`), `red` (`#B91C1C`), `orange` (`#C2410C`), `green` (`#15803D`), or any `#RRGGBB` hex code.
- **Change color:** Pass the new `color` value on an `overleaf_edit_file` / `overleaf_write_file` call with `colorEdits: true`; this updates `\definecolor{aieditcolor}{HTML}{...}` inside the sentinel block without duplicating `\usepackage{xcolor}`.
- **Inspect edits:** `overleaf_manage_ai_edits(alias, action: "list", path?)` (safe in `read-only`).
- **Hide / show highlights in PDF:** `overleaf_manage_ai_edits(alias, action: "toggle_visibility", visible: false)` switches `\aiedit` to plain pass-through without deleting markers; set `visible: true` to restore color.
- **Accept / unwrap edits:** `overleaf_manage_ai_edits(alias, action: "accept", path?, indices?)` unwraps either selected 0-based `indices` in `path` or all spans project-wide. When zero `\aiedit{...}` spans remain across the project, the sentinel preamble block is removed automatically while keeping any user-authored `xcolor` import untouched.
- Review with `overleaf_diff(alias)` and obtain explicit approval before calling `overleaf_push`.
