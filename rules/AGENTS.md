# Overleaf Plugin Guardrails

These rules apply whenever the Overleaf plugin is enabled, across all workflows (Paid Git MCP, Free Browser, and Free ZIP).

## 1. Read-Only by Default

- Treat every Overleaf project as **read-only by default**, whether accessed through the `overleaf-git` MCP server, the browser subagent, or an exported ZIP folder.
- Reading files, listing directory trees, inspecting document structure, pulling remote updates, checking diffs, and listing `\aiedit{...}` spans are allowed without unlocking writes.
- Do not modify files, upload plots/figures, or push changes until the user explicitly requests and approves those actions.

## 2. Explicit Approval Gates Before Writes, Uploads, and Pushes

- **Unlocking write mode (Git MCP):** Before calling `overleaf_set_mode(alias, "read-write")`, ask the user for explicit approval naming the project alias and note that `read-write` mode persists across sessions in `projects.json` until locked back to `"read-only"`.
- **Pushing to Overleaf (Git MCP):** Before calling `overleaf_push` with `approvedByUser: true`, always run `overleaf_diff` first and show the user:
  - the unified text diff,
  - any staged binary assets and their sizes,
  - any untracked files, and
  - the exact proposed commit message.
  Never push automatically, never set `approvedByUser: true` without explicit confirmation after showing the diff, and never force-push over collaborator commits.
- **Uploading plots/figures (all modes):** Before staging/uploading a plot (`overleaf_upload_asset` + push, or Overleaf's Upload dialog in Free Browser mode), show the user the local source filename, destination path, file size (including any warning over 10 MB), and any proposed `\begin{figure}` snippet.
- **Browser edits (Free Browser mode):** Never type into or overwrite Overleaf's live web editor until you have shown the user the exact proposed diff or replacement text and received explicit approval.
- **Unregistering or discarding:** Ask for explicit confirmation before calling `overleaf_remove_project` with `deleteLocalClone: true` or `overleaf_discard_changes` on work the user may want to keep.

## 3. Credential Hygiene

- **Never** ask for, accept, extract, store, or use `overleaf_session2` browser cookies or undocumented private Overleaf APIs.
- **Never** log, echo, display, commit, or write `OVERLEAF_GIT_TOKEN` (or any custom `tokenEnvVar` value) into `.git/config`, `projects.json`, LaTeX files, diffs, or commit messages.
- Keep Overleaf Git tokens strictly scoped to `https://git.overleaf.com`. For self-hosted Overleaf / Server Pro remotes, use `authMode: "credential-helper"`.
- In Free Browser mode, let the user sign in natively inside the browser pane; never ask for their Overleaf password or MFA codes.

## 4. AI Color Mode Safety (`\aiedit{...}`)

- AI Color Mode is **opt-in** (off by default). Enable `colorEdits: true` or insert `\aiedit{...}` only when the user asks to highlight LLM-authored edits.
- When colored edits are requested, follow [ai-color-latex.md](../skills/overleaf/references/ai-color-latex.md) strictly so LaTeX continues to compile cleanly.
- **Never** wrap structural LaTeX commands or environments inside `\aiedit{...}`, including `\part`, `\chapter`, `\section`, `\subsection`, `\subsubsection`, `\paragraph`, `\subparagraph`, `\begin{...}`, `\end{...}`, `\label`, `\caption`, `\item`, `\documentclass`, `\usepackage`, `\RequirePackage`, `\input`, `\include`, `\subfile`, `\bibliography`, `\bibliographystyle`, `\addbibresource`, table alignment `&`, or row/line breaks `\\`.
- For figure captions, place `\aiedit{...}` *inside* `\caption{\aiedit{...}}` — never wrap `\caption{...}` itself or `\begin{figure}...\end{figure}`.
- Never silently accept or strip existing `\aiedit{...}` spans; ask the user before calling `overleaf_manage_ai_edits` with `action: "accept"` or removing markers manually.
