# Overleaf Antigravity Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Marketplace-ready hybrid Antigravity plugin (`overleaf`) supporting Paid/Institutional/Self-hosted Overleaf projects via a zero-dependency Node.js Git MCP server and Free Overleaf projects via Browser/ZIP skill workflows, with persistent per-project read-only/read-write gating, explicit push confirmation, plot/figure uploading, and opt-in LaTeX colored LLM edits (`\aiedit{...}`).

**Architecture:** The plugin packages four focused Node.js ESM server modules (`registry.mjs`, `git-client.mjs`, `latex-utils.mjs`, `index.mjs`) behind a stdio JSON-RPC 2.0 MCP server (`overleaf-git`) alongside Antigravity plugin metadata (`plugin.json`, `auth.json`, `mcp_config.json`), always-on guardrails (`rules/AGENTS.md`), and hybrid Paid/Free/Color/Plot skills (`skills/overleaf/`). All Git writes stage locally first and require explicit `read-write` unlock plus `approvedByUser: true` on `overleaf_push`; Free users follow matching approval-gated Browser and ZIP workflows.

**Tech Stack:** Zero-dependency Node.js (>= 18, ESM `.mjs`), built-in `node:test` + `node:assert/strict`, `git` CLI, Antigravity Plugin Specification (`plugin.json`, `auth.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/`).

**Spec:** `docs/superpowers/specs/2026-12-29-overleaf-plugin-design.md`

## Global Constraints

- Zero external runtime dependencies: `server/` uses only Node.js >= 18 built-in modules and the `git` CLI.
- All MCP tool names must be prefixed with `overleaf_`; MCP server ID is `overleaf-git`.
- `plugin.json` must use `name: "overleaf"`, `displayName: "Overleaf"`, `logo: "assets/logo.svg"` (1:1 square SVG), 3 `suggestedPrompts`, and only supported top-level manifest fields.
- Never write `OVERLEAF_GIT_TOKEN` into `.git/config`, `projects.json`, logs, CLI arguments, or error output; scope `OVERLEAF_GIT_TOKEN` strictly to `git.overleaf.com`.
- Never run `git push --force`; never push or modify Overleaf without explicit user approval.
- Every newly registered project starts in `mode: "read-only"`; `read-write` persists in `projects.json` once unlocked, while `overleaf_push` always requires `approvedByUser: true`.
- Plot uploads allow `.png`, `.pdf`, `.svg`, `.jpg`, `.jpeg`, `.eps`, `.tikz`, `.csv` with soft warning > 10 MB and hard cap at 50 MB.
- `rules/AGENTS.md` must be plain markdown with no YAML frontmatter.

## Review Focus

1. **Commented-out `% \usepackage{xcolor}` in preamble:** `ensureAiColorPreamble` must ignore commented lines so it still inserts `\usepackage{xcolor}` when only a commented import exists. (Pinned in Task 2)
2. **Escaped braces (`\{`, `\}`), `%` comments containing `{`/`}`, and `verbatim`/`lstlisting` blocks around `\aiedit{...}`:** Balanced-brace parsing, linting, and `acceptAiEdits` must not desynchronize or corrupt LaTeX source. (Pinned in Task 2)
3. **Host-scoped credentials & secret redaction:** `OVERLEAF_GIT_TOKEN` must only be supplied to `git.overleaf.com` (never self-hosted remotes) and any token occurrence must be redacted from error messages. (Pinned in Task 1)
4. **Path traversal & symlink escape:** `overleaf_read_file`, `overleaf_edit_file`, `overleaf_write_file`, and `overleaf_upload_asset` must reject `../` paths and symlinks resolving outside the project repo root. (Pinned in Task 1)
5. **Remote drift deadlock & untracked plot discard:** When both remote Overleaf commits and staged local edits exist, `overleaf_push` refuses safely, `overleaf_pull(strategy="stash_and_pull")` reconciles cleanly (or returns structured conflict info without losing work), and `overleaf_discard_changes` removes untracked staged plots as well as tracked modifications. (Pinned in Task 1 & Task 3)

---

### Task 1: Project Scaffold, Registry, Safe Paths & Git Client

**Files:**
- Create: `package.json`
- Create: `.gitignore`
- Create: `server/registry.mjs`
- Create: `server/git-client.mjs`
- Test: `server/test/git-client.test.mjs`

**Interfaces:**
- Consumes: Node built-ins (`node:fs`, `node:path`, `node:os`, `node:child_process`, `node:crypto`), `git` CLI.
- Produces (`server/registry.mjs`):
  - `resolveDataDir(env?: NodeJS.ProcessEnv): string`
  - `normalizeOverleafUrl(urlOrId: string): { gitUrl: string, projectId: string | null, hostname: string | null, defaultAuthMode: "overleaf-token" | "credential-helper" }`
  - `validateAlias(alias: string): string`
  - `resolveSafeRepoPath(repoDir: string, relPath: string): string`
  - `loadRegistry(dataDir: string): { projects: Record<string, ProjectEntry> }`
  - `saveRegistry(dataDir: string, registry: { projects: Record<string, ProjectEntry> }): void`
  - `getProject(dataDir: string, alias: string): ProjectEntry`
  - `getRepoDir(dataDir: string, alias: string): string`
- Produces (`server/git-client.mjs`):
  - `ALLOWED_ASSET_EXTENSIONS: Set<string>` (`.png`, `.pdf`, `.svg`, `.jpg`, `.jpeg`, `.eps`, `.tikz`, `.csv`)
  - `ASSET_SOFT_WARN_BYTES = 10 * 1024 * 1024`
  - `ASSET_HARD_CAP_BYTES = 50 * 1024 * 1024`
  - `resolveAuthForProject(project: ProjectEntry, dataDir: string, env?: NodeJS.ProcessEnv): { username: string, token: string } | null`
  - `redactSecrets(text: string, secrets: string[]): string`
  - `cloneProject(gitUrl: string, repoDir: string, auth: { username: string, token: string } | null): Promise<void>`
  - `pullProject(repoDir: string, auth: { username: string, token: string } | null, strategy?: "abort" | "stash_and_pull"): Promise<{ status: "up_to_date" | "pulled" | "reconciled" | "conflict" | "dirty_aborted", ahead: number, behind: number, conflictedFiles?: string[], conflictDetails?: Array<{ file: string, excerpt: string }>, message: string }>`
  - `getStatusAndDiff(repoDir: string, relPath?: string): Promise<{ dirty: boolean, textDiff: string, binaryAssets: Array<{ path: string, status: string, sizeBytes: number }>, untrackedFiles: string[] }>`
  - `stageAsset(repoDir: string, sourceLocalPath: string, destRelPath: string): Promise<{ destRelPath: string, sizeBytes: number, warning: string | null }>`
  - `discardChanges(repoDir: string, relPath?: string): Promise<{ reverted: string[] }>`
  - `commitAndPush(repoDir: string, auth: { username: string, token: string } | null, commitMessage: string): Promise<{ commitHash: string, summary: string }>`

- [ ] **Step 1: Initialize `package.json`, `.gitignore`, and git repo**

Create `package.json` with `"name": "antigravity-overleaf-plugin"`, `"version": "0.1.0"`, `"type": "module"`, `"engines": { "node": ">=18.0.0" }`, and `"scripts": { "test": "node --test server/test/*.test.mjs" }`. Create `.gitignore` ignoring `node_modules/`, `.DS_Store`, `*.tmp`. Initialize git repo if not initialized.

- [ ] **Step 2: Write failing tests in `server/test/git-client.test.mjs`**

Write tests using `node:test` and `node:assert/strict` with temporary directories and local bare git repos (`git init --bare`) asserting:
1. `normalizeOverleafUrl`: converts `https://www.overleaf.com/project/65f1a2b3c4d5e6f7a8b9c0d1` and bare `65f1a2b3c4d5e6f7a8b9c0d1` to `https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1` with `defaultAuthMode: "overleaf-token"`, and custom URL `https://overleaf.uni.edu/git/abc` to `defaultAuthMode: "credential-helper"`.
2. `resolveDataDir`: honors `OVERLEAF_DATA_DIR`, ignores unexpanded literal `"${PLUGIN_DATA}"`, uses expanded `PLUGIN_DATA` when set, falls back to `~/.antigravity-overleaf`.
3. `resolveAuthForProject` & `redactSecrets` *(Review Focus #3)*: returns `OVERLEAF_GIT_TOKEN` ONLY when hostname is `git.overleaf.com`; returns `null` for self-hosted URL even when `OVERLEAF_GIT_TOKEN` is set in env; reads `<dataDir>/credentials.json` (mode `0600`) fallback for `git.overleaf.com`; `redactSecrets` replaces token occurrences with `[REDACTED]`.
4. `resolveSafeRepoPath` *(Review Focus #4)*: rejects `../secret.txt`, absolute paths outside repo, `.git/config`, and symlinks pointing outside `repoDir`.
5. `cloneProject`, `getStatusAndDiff`, `stageAsset`, `discardChanges`, `commitAndPush`, `pullProject` *(Review Focus #5)*:
   - Clones bare repo, verifies binary PNG asset staging (`stageAsset`), rejects `.exe` extension, rejects >50 MB file, surfaces binary asset size in `getStatusAndDiff`, and removes untracked staged plot on `discardChanges`.
   - Stages edit, commits and pushes cleanly to bare repo when up to date.
   - Simulates remote collaborator push to bare repo + local staged edit: `commitAndPush` rejects with remote-drift error (no force push); `pullProject(..., "abort")` returns `status: "dirty_aborted"`; `pullProject(..., "stash_and_pull")` cleanly reconciles non-conflicting remote + local edits (`status: "reconciled"`), and returns `status: "conflict"` with `conflictedFiles` when the same line conflicts.

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test server/test/git-client.test.mjs`
Expected: FAIL (`ERR_MODULE_NOT_FOUND` for `registry.mjs` / `git-client.mjs`).

- [ ] **Step 4: Implement `server/registry.mjs` and `server/git-client.mjs`**

Implement all exported functions matching the Interfaces block:
- `registry.mjs`: defensive `resolveDataDir`, URL/ID normalizer, alias validation (`^[a-z0-9][a-z0-9._-]{0,63}$`), `fs.realpathSync` + parent-walk check in `resolveSafeRepoPath` blocking `.git` internals and symlink escapes, atomic JSON registry read/write.
- `git-client.mjs`: `runGit` using `execFile` (never shell string interpolation) with `GIT_TERMINAL_PROMPT=0` and ephemeral `GIT_ASKPASS` script (`mode: 0o700`, unlinked in `finally`) when `auth` is provided; `redactSecrets` applied to stdout/stderr on errors; `pullProject` supporting `"abort"` and `"stash_and_pull"` with structured conflict extraction; `stageAsset` enforcing extension whitelist + 10 MB warning + 50 MB hard cap; `discardChanges` handling both tracked `git checkout --` and untracked file removal; `commitAndPush` fetching first, verifying `HEAD..@{u}` count is 0, staging, committing, and pushing without `--force`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test server/test/git-client.test.mjs`
Expected: All tests PASS (0 failures).

- [ ] **Step 6: Commit**

```bash
git add package.json .gitignore server/registry.mjs server/git-client.mjs server/test/git-client.test.mjs
git commit -m "feat(server): add project registry, safe path checks, and git client"
```

---

### Task 2: LaTeX Structure Parser & AI Color Engine

**Files:**
- Create: `server/latex-utils.mjs`
- Test: `server/test/latex-utils.test.mjs`

**Interfaces:**
- Consumes: Node built-ins (`node:fs`, `node:path`).
- Produces (`server/latex-utils.mjs`):
  - `AI_COLOR_PRESETS: Record<string, string>` (`blue`: `#1D4ED8`, `teal`: `#0F766E`, `purple`: `#7E22CE`, `red`: `#B91C1C`, `orange`: `#C2410C`, `green`: `#15803D`)
  - `resolveAiColorHex(colorInput?: string): { name: string, hex: string }` (hex without `#`, uppercase 6 digits)
  - `detectMainTexFile(repoDir: string, preferredMainFile?: string): string | null`
  - `detectFiguresDir(repoDir: string, mainTexContent?: string): string`
  - `parseLatexStructure(repoDir: string, preferredMainFile?: string): { mainFile: string | null, figuresDir: string, sections: Array<{ file: string, level: string, title: string, line: number }>, includes: Array<{ from: string, target: string, line: number }>, bibFiles: string[] }`
  - `ensureAiColorPreamble(texContent: string, colorInput?: string): { content: string, changed: boolean, addedXcolor: boolean, colorHex: string }`
  - `findAiEdits(texContent: string, relPath?: string): Array<{ file: string, index: number, startLine: number, endLine: number, startOffset: number, endOffset: number, innerText: string, preview: string }>`
  - `lintAiEditContent(texContent: string): { valid: boolean, errors: string[] }`
  - `isPlainProse(text: string): boolean`
  - `wrapPlainProse(text: string): string`
  - `acceptAiEdits(texContent: string, indices?: number[]): { content: string, acceptedCount: number, remainingCount: number }`
  - `toggleAiColorVisibility(texContent: string, visible: boolean): { content: string, changed: boolean, visible: boolean }`
  - `removeAiColorPreambleIfUnused(texContent: string, totalRemainingAcrossProject: number): { content: string, removed: boolean }`

- [ ] **Step 1: Write failing tests in `server/test/latex-utils.test.mjs`**

Write unit tests asserting:
1. `detectMainTexFile` & `parseLatexStructure`: finds `main.tex` (with `\documentclass` + `\begin{document}`), parses `\section`/`\subsection`/`\input{sections/intro}`/`\bibliography{refs}`, detects `\graphicspath{{figs/}{img/}}` → `figs`, falls back to existing `figures/`/`images/` or default `figures`.
2. `ensureAiColorPreamble` *(Review Focus #1)*:
   - Inserts `\usepackage{xcolor}` + sentinel block with `\definecolor{aieditcolor}{HTML}{1D4ED8}` and `\providecommand{\aiedit}[1]{{\color{aieditcolor}#1}}` before `\begin{document}` when absent.
   - Does NOT insert `\usepackage{xcolor}` when `\usepackage[dvipsnames]{xcolor}` is already uncommented.
   - DOES insert `\usepackage{xcolor}` when the only occurrence is commented out (`% \usepackage{xcolor}`).
   - Updates existing sentinel block color idempotently when called again with `teal` (`0F766E`).
3. `findAiEdits` & `acceptAiEdits` *(Review Focus #2)*:
   - Correctly handles nested commands (`\aiedit{See \textbf{Table~\ref{t1}} and $x_{i}^{2}$.}`), escaped braces (`\aiedit{Set $\{a, b\}$}`), `%` comments containing `{` or `}` inside or outside `\aiedit`, and ignores `\aiedit{...}` inside `\begin{verbatim}...\end{verbatim}` or `\begin{lstlisting}...\end{lstlisting}`.
   - Unwraps all or selected indices cleanly, preserving exact inner text, and `removeAiColorPreambleIfUnused` removes the sentinel block when `totalRemainingAcrossProject === 0` (leaving existing user packages untouched).
4. `lintAiEditContent`:
   - Accepts valid `\aiedit{prose}`, `\section{\aiedit{Title}}`, `\caption{\aiedit{Plot caption}} \label{fig:1}`.
   - Rejects unbalanced braces in `\aiedit{unclosed`.
   - Rejects forbidden structural wraps: `\aiedit{\section{Bad}}`, `\aiedit{\begin{figure}...\end{figure}}`, `\aiedit{\label{sec:a}}`, and table cell separators `a & b \\` directly inside `\aiedit{...}`.
5. `toggleAiColorVisibility`: flips `\providecommand{\aiedit}[1]{{\color{aieditcolor}#1}}` to `\providecommand{\aiedit}[1]{#1}` (`visible: false`) and back (`visible: true`).
6. `isPlainProse` & `wrapPlainProse`: returns `true` for normal prose (including inline `\emph{...}` / `$x$`), `false` for `\section`, `\begin{...}`, `&`, `\\`, `\label`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test server/test/latex-utils.test.mjs`
Expected: FAIL (`ERR_MODULE_NOT_FOUND` for `latex-utils.mjs`).

- [ ] **Step 3: Implement `server/latex-utils.mjs`**

Implement a character-level LaTeX scanner that tracks:
- `%` line comments (skipping escaped `\%`)
- `verbatim` and `lstlisting` environments (skipped by macro scanning)
- Escaped characters (`\\`, `\{`, `\}`, `\%`)
- Balanced `{...}` argument parsing for `\aiedit{...}`
Use this single scanner for `findAiEdits`, `lintAiEditContent`, and `acceptAiEdits` so all three agree identically on brace boundaries.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test server/test/latex-utils.test.mjs`
Expected: All tests PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git add server/latex-utils.mjs server/test/latex-utils.test.mjs
git commit -m "feat(server): add LaTeX structure parser and AI color engine"
```

---

### Task 3: Zero-Dependency MCP Stdio Server (`server/index.mjs`)

**Files:**
- Create: `server/index.mjs`
- Test: `server/test/mcp-server.test.mjs`

**Interfaces:**
- Consumes: All exported functions from `server/registry.mjs`, `server/git-client.mjs`, `server/latex-utils.mjs`.
- Produces: Executable stdio JSON-RPC 2.0 MCP server (`node server/index.mjs`) exposing 15 `overleaf_*` tools:
  1. `overleaf_list_projects` (`readOnlyHint: true`)
  2. `overleaf_add_project` (`openWorldHint: true`)
  3. `overleaf_remove_project` (`destructiveHint: true`)
  4. `overleaf_set_mode` (`idempotentHint: true`)
  5. `overleaf_pull` (`openWorldHint: true`)
  6. `overleaf_list_files` (`readOnlyHint: true`)
  7. `overleaf_read_file` (`readOnlyHint: true`)
  8. `overleaf_get_structure` (`readOnlyHint: true`)
  9. `overleaf_diff` (`readOnlyHint: true`)
  10. `overleaf_edit_file` (local write; gated on `read-write`; supports `colorEdits`, `color`, `autoWrapPlainProse`)
  11. `overleaf_write_file` (local write; gated on `read-write`)
  12. `overleaf_upload_asset` (local write; gated on `read-write`; auto-detects figures dir if `destPath` omitted; returns `\includegraphics` snippet)
  13. `overleaf_discard_changes` (`destructiveHint: true`; gated on `read-write`)
  14. `overleaf_manage_ai_edits` (`action: "list" | "accept" | "toggle_visibility"`; `list` works in `read-only`, mutating actions gated on `read-write`)
  15. `overleaf_push` (`destructiveHint: true`, `openWorldHint: true`; gated on `read-write` AND `approvedByUser === true` AND non-empty `commitMessage`)

- [ ] **Step 1: Write failing end-to-end stdio tests in `server/test/mcp-server.test.mjs`**

Spawn `node server/index.mjs` with `OVERLEAF_DATA_DIR` pointing to a temp dir and a local bare git repo containing a sample LaTeX paper (`main.tex` + `sections/intro.tex`). Send newline-delimited JSON-RPC 2.0 messages over stdin and assert:
1. `initialize` returns `protocolVersion`, `serverInfo: { name: "overleaf-git", version: "0.1.0" }`, and `capabilities: { tools: {} }`.
2. `tools/list` returns all 15 `overleaf_*` tools with valid `inputSchema` and `annotations` (`readOnlyHint`, `destructiveHint`, `openWorldHint`).
3. `overleaf_add_project` clones the bare repo in `mode: "read-only"`.
4. `overleaf_list_files`, `overleaf_read_file`, and `overleaf_get_structure` succeed in `read-only` mode.
5. `overleaf_edit_file`, `overleaf_upload_asset`, and `overleaf_push` all return `isError: true` while project is `read-only`.
6. `overleaf_set_mode(alias, mode="read-write")` persists across a fresh server restart (verify persistence!).
7. `overleaf_edit_file` with `colorEdits: true`:
   - Rejects invalid structural `\aiedit{\section{Bad}}` without modifying disk.
   - Succeeds on valid `\aiedit{...}` edit, auto-adds `\usepackage{xcolor}` + `\aiedit` preamble to `main.tex`, returns unified diff.
8. `overleaf_upload_asset` stages a local PNG plot into detected figures dir, returns `\includegraphics` path, and appears in `overleaf_diff`.
9. `overleaf_push` without `approvedByUser: true` fails with `isError: true`; with `approvedByUser: true` commits and pushes both `.tex` edits and PNG plot to the bare repo.
10. `overleaf_manage_ai_edits`: `list` finds the `\aiedit` span; `toggle_visibility(visible=false)` flips macro to `#1`; `accept` unwraps `\aiedit{...}` and removes the sentinel preamble block cleanly.
11. `overleaf_discard_changes` removes an untracked staged plot + reverts tracked edits *(Review Focus #5)*.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test server/test/mcp-server.test.mjs`
Expected: FAIL (`Cannot find module .../server/index.mjs`).

- [ ] **Step 3: Implement `server/index.mjs`**

Implement the zero-dep stdio JSON-RPC 2.0 loop (`readline` on `process.stdin`, writing single-line JSON responses to `process.stdout`, logging fatal diagnostics only to `process.stderr`), full tool registry with schemas and MCP annotations, and dispatch handlers delegating to `registry.mjs`, `git-client.mjs`, and `latex-utils.mjs`. Keep `assertReadWrite(project)` centralized so no write handler can forget the gate.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test server/test/mcp-server.test.mjs`
Expected: All tests PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git add server/index.mjs server/test/mcp-server.test.mjs
git commit -m "feat(server): implement zero-dep stdio MCP server with 15 overleaf tools"
```

---

### Task 4: Antigravity Plugin Bundle, Guardrails, Hybrid Skills, Logo, Docs & Verification

**Files:**
- Create: `plugin.json`
- Create: `auth.json`
- Create: `mcp_config.json`
- Create: `assets/logo.svg`
- Create: `rules/AGENTS.md`
- Create: `skills/overleaf/SKILL.md`
- Create: `skills/overleaf/references/ai-color-latex.md`
- Create: `skills/overleaf/references/free-workflows.md`
- Create: `README.md`
- Test: `server/test/bundle.test.mjs`

**Interfaces:**
- Consumes: `server/index.mjs` (invoked via `mcp_config.json`: `command: "node"`, `args: ["server/index.mjs"]`), Antigravity Plugin Manifest & Auth schema.
- Produces: Complete Marketplace-ready Antigravity plugin bundle + automated bundle verification test suite.

- [ ] **Step 1: Write failing bundle validation tests in `server/test/bundle.test.mjs`**

Write tests asserting:
1. `plugin.json` parses cleanly, `name === "overleaf"` (matches `^[a-z0-9]+(-[a-z0-9]+)*$`), does not start with reserved brand prefixes (`antigravity`, `gemini`, `claude`, `cursor`), uses only supported top-level keys (`name`, `displayName`, `version`, `description`, `logo`, `suggestedPrompts`, `author`, `homepage`, `repository`, `disabled`), has `suggestedPrompts.length === 3`, and `logo` resolves to an existing local file inside the plugin root.
2. `assets/logo.svg` exists, is valid SVG with a 1:1 square `viewBox` (e.g. `0 0 256 256`).
3. `auth.json` parses cleanly, declares optional `overleaf` API-key provider targeting `git.overleaf.com` with `OVERLEAF_GIT_TOKEN` and `optional: true`.
4. `mcp_config.json` parses cleanly, registers `overleaf-git` pointing to `server/index.mjs` which exists on disk, and contains no hardcoded secrets or empty-string env overrides.
5. `rules/AGENTS.md` exists, contains no YAML frontmatter (`!content.startsWith("---")`), and explicitly states read-only-by-default, push/edit approval gates, and AI color safety.
6. `skills/overleaf/SKILL.md` exists with valid YAML frontmatter (`name: overleaf`, `description`), plus both reference files (`ai-color-latex.md`, `free-workflows.md`) exist and are non-empty.
7. `README.md` exists and covers Paid Git setup, Free Browser/ZIP modes, AI Color Mode, Plot uploading, and Marketplace submission checklist.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test server/test/bundle.test.mjs`
Expected: FAIL (`ENOENT` for `plugin.json`, `auth.json`, etc.).

- [ ] **Step 3: Author all plugin bundle files**

Create:
- `plugin.json`: `name: "overleaf"`, `displayName: "Overleaf"`, `version: "0.1.0"`, concise description covering Paid Git + Free Browser/ZIP + AI colored edits + plot uploads, `logo: "assets/logo.svg"`, 3 practical `suggestedPrompts`.
- `auth.json`: optional `overleaf` provider (`delivery: "env"`, `domains: ["git.overleaf.com"]`, `env: { "OVERLEAF_GIT_TOKEN": "{key}" }`, `optional: true`, setup URL `https://www.overleaf.com/user/settings`).
- `mcp_config.json`: `overleaf-git` with `command: "node"`, `args: ["server/index.mjs"]` (no empty-string `OVERLEAF_GIT_TOKEN` override so host/auth env flows through cleanly).
- `assets/logo.svg`: clean 1:1 square (`viewBox="0 0 256 256"`) Overleaf-inspired green leaf + LaTeX pen/spark motif with ~10% margin and high contrast for both light and dark themes.
- `rules/AGENTS.md`: plain markdown (no frontmatter) enforcing:
  1. Read-only by default across all modes (Git, Browser, ZIP).
  2. Explicit user approval before calling `overleaf_set_mode(..., "read-write")`, `overleaf_push`, browser edits, or plot uploads — always show diff/upload summary first.
  3. Never ask for or use `overleaf_session2` cookies; never log/commit `OVERLEAF_GIT_TOKEN`.
  4. When colored LLM edits are requested, use `\aiedit{...}` safely per `ai-color-latex.md` and never wrap structural LaTeX commands.
- `skills/overleaf/SKILL.md`: crisp routing workflow (Paid Git MCP vs Free Browser vs Free ZIP), multi-project reading, approval-gated editing, plot uploading (with `\begin{figure}` template & AI-color caption handling), and AI Color Mode lifecycle (enable, change color, hide, accept).
- `skills/overleaf/references/ai-color-latex.md`: comprehensive LaTeX edge-case guide (headings, citations, labels, math, tables, figures, `xcolor` clash avoidance, optional `\aidel`).
- `skills/overleaf/references/free-workflows.md`: step-by-step Free-plan workflows for Browser subagent (native login, reading files, approval-gated edits, staging plots into `browser_sandbox/uploads/` for Upload dialog) and Local/ZIP export-import.
- `README.md`: end-user guide + Marketplace submission instructions.

- [ ] **Step 4: Run full test suite (`npm test`)**

Run: `npm test`
Expected: All test files (`git-client.test.mjs`, `latex-utils.test.mjs`, `mcp-server.test.mjs`, `bundle.test.mjs`) PASS with 0 failures.

- [ ] **Step 5: Commit and verify clean repo**

```bash
git add plugin.json auth.json mcp_config.json assets/ rules/ skills/ README.md server/test/bundle.test.mjs docs/
git commit -m "feat(plugin): add Antigravity plugin bundle, skills, rules, logo, and docs"
git status
```

- [ ] **Step 6: Install locally to `~/.gemini/config/plugins/overleaf` for immediate use**

Copy/sync the built plugin directory (excluding `.git/` and `docs/`) to `~/.gemini/config/plugins/overleaf` (or symlink cleanly if supported — verify `plugin.json` parses cleanly on disk and test `node ~/.gemini/config/plugins/overleaf/server/index.mjs` handshake). Return clickable `[Overleaf](customization://overleaf)` link per the `plugin` skill.
