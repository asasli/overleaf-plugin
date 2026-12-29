# Design Document: Antigravity Overleaf Plugin (`overleaf`)

**Date:** 2026-12-29
**Status:** Approved
**Target Repository:** `overleaf-plugin` (`https://github.com/asasli/overleaf-plugin`)

---

## 1. Intent & Why

Academic and technical authors frequently work across multiple LaTeX manuscripts, theses, grant proposals, and slide decks in Overleaf. They want Antigravity to read across their Overleaf projects (for context, cross-referencing, consistency checks, or editing) and apply edits or upload plots **only when explicitly allowed** — never silently overwriting live manuscripts.

When the LLM writes or edits LaTeX prose, authors also want an opt-in way to visually distinguish LLM-authored changes in a distinct color inside the compiled Overleaf PDF so they can review, revise, and later accept or strip those markers cleanly.

The author has a **paid Overleaf account** (with Git integration), and wants to package the plugin for submission to the **Antigravity Agent Marketplace** so **free-tier Overleaf users** can also use it cleanly and safely.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. **Multi-project read access:** Read files, directory trees, and LaTeX document structure (`\section`, `\input`, `\include`, `.bib`, `\graphicspath`) across multiple Overleaf projects.
2. **Read-only by default with persistent per-project write toggle + push approval:** Every newly added project starts `read-only`. Once the user authorizes edits on a project, that project persists as `read-write` across sessions until locked again, while every remote `push` (or browser edit / plot upload) still requires explicit user confirmation after reviewing the diff/summary.
3. **Hybrid Paid + Free Overleaf support:**
   - **Paid / Institutional / Self-hosted Overleaf:** Fast, reliable local MCP server over Overleaf's official Git bridge (`https://git.overleaf.com/<project-id>` or custom self-hosted Git URL).
   - **Free Overleaf accounts:** Clean skill-driven workflows using Antigravity's built-in browser subagent (user logs in natively in the browser) and/or local ZIP export/import.
4. **Opt-in colored LLM edits ("AI Color Mode"):** When requested by the user, LLM edits are wrapped in a LaTeX-safe semantic macro (`\aiedit{...}`) rendered in a configurable color so the user can visually spot and revise them in the PDF, and later hide or accept/unwrap them cleanly.
5. **Plot & figure uploading:** Upload local plots/figures (`.png`, `.pdf`, `.svg`, `.jpg`, `.jpeg`, `.eps`, `.tikz`, `.csv`) into an Overleaf project (auto-detecting `figures/` / `figs/` / `images/` or `\graphicspath`), with optional LaTeX `\begin{figure}...\includegraphics...\end{figure}` insertion (respecting AI Color Mode on captions if active) and the same explicit approval gate.
6. **Marketplace-ready packaging:** Valid `plugin.json`, `auth.json`, `mcp_config.json`, `skills/`, `rules/AGENTS.md`, square 1:1 `assets/logo.svg`, comprehensive `README.md`, zero external runtime installs for end users (pure Node.js >= 18), and clean Marketplace validation.

### Non-Goals
- Bundling or installing a local LaTeX compiler (`pdflatex`/`xelatex`) — Overleaf compiles in the cloud.
- Real-time collaborative cursor / live OT editing over Overleaf's private Socket.IO protocol.
- Managing Overleaf sharing permissions, billing, or commenting threads natively via undocumented APIs.

### Anti-Goals (Failure Conditions)
- **Silent or unapproved remote writes:** Pushing commits, uploading plots, or editing a live Overleaf project without explicit user confirmation.
- **Session-cookie scraping (`overleaf_session2`) or unofficial private API reverse-engineering:** Fragile, poor security UX, risks Cloudflare/ToS conflicts and Marketplace rejection.
- **Credential leakage:** Writing `OVERLEAF_GIT_TOKEN` into `.git/config`, `projects.json`, logs, or process arguments, or leaking an `overleaf.com` token to a self-hosted Git remote.
- **Breaking LaTeX compilation:** Causing `Option clash for package xcolor`, wrapping unbalanced braces, or wrapping structural commands/environments (`\section`, `\begin{figure}`, table cell `&`/`\\`) inside `\aiedit{...}`.
- **Force-pushing over collaborators:** Never run `git push --force`; always detect remote drift and reconcile safely.

---

## 3. Constraints

1. **Overleaf Platform Limits:**
   - Official Git integration (`git.overleaf.com`) is available on Paid, Institutional (Overleaf Commons), and Server Pro / self-hosted instances with Git enabled.
   - Overleaf's Git bridge has no project-enumeration API; projects are registered by Overleaf Project URL/ID (or custom Git URL) under a user-chosen alias.
   - Free `overleaf.com` accounts have no official Git/API sync; only web UI access and `.zip` download/upload are officially supported.
2. **Antigravity Plugin & Marketplace Requirements:**
   - `plugin.json` uses lowercase kebab-case `name` (`overleaf`), avoids reserved brand prefixes, includes a local 1:1 square logo (`assets/logo.svg`), and contains only supported top-level fields.
   - `rules/AGENTS.md` is auto-loaded by Antigravity as always-on rules whenever the plugin is enabled.
   - MCP server and tool names are prefixed (`overleaf-git`, `overleaf_*`) to prevent global collisions.
   - No plaintext secrets committed anywhere.
3. **Runtime & Portability:**
   - MCP server written in **zero-dependency Node.js (ESM, Node >= 18)** so Marketplace users need zero runtime installs (`npm install` / `uv` / venvs) and tests run offline via `node --test`.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Verdict |
| :--- | :--- | :--- | :--- |
| **1. Hybrid: Git MCP (Paid) + Browser/ZIP Workflow (Free)** | Official Git-bridge MCP server for Paid/Institutional/Self-hosted accounts + clean Browser subagent & Local/ZIP workflows for Free accounts, sharing the same LaTeX AI-color conventions, plot upload support, and approval guardrails. | Two workflow paths to document and maintain, but 100% Marketplace-safe, top-tier UX for Paid users, and genuinely usable for Free users. | **Selected** |
| **2. Paid-Only Git MCP** | Pure Git-bridge MCP server targeting Paid/Self-hosted users only. | Simpler and fastest to build, but excludes Free Overleaf users from direct cloud workflows. | Dropped |
| **3. Browser-First Only** | No MCP server; all reads/writes go through Antigravity's browser subagent on `overleaf.com`. | Zero setup and automatic project listing for everyone, but slower, fragile against Overleaf UI updates, and poor for multi-file diffs. | Dropped |
| **4. Session-Cookie Scraping (`overleaf_session2`)** | Unofficial HTTP/Socket.IO client using browser cookies to bypass Free-plan limits. | Fragile, poor security UX, Cloudflare/ToS risk, likely Marketplace rejection. | Dropped upfront |

---

## 5. Detailed Design

### 5.1 Plugin Bundle Structure

```text
overleaf-plugin/
├── plugin.json
├── auth.json
├── mcp_config.json
├── README.md
├── assets/
│   └── logo.svg
├── rules/
│   └── AGENTS.md
├── skills/
│   └── overleaf/
│       ├── SKILL.md
│       └── references/
│           ├── ai-color-latex.md
│           └── free-workflows.md
└── server/
    ├── index.mjs
    ├── git-client.mjs
    ├── registry.mjs
    ├── latex-utils.mjs
    └── test/
        ├── git-client.test.mjs
        ├── latex-utils.test.mjs
        ├── mcp-server.test.mjs
        └── bundle.test.mjs
```

### 5.2 Data Storage, Credentials & Host-Scoped Security (Paid Git MCP)

- **State Directory:** `process.env.OVERLEAF_DATA_DIR` -> expanded `process.env.PLUGIN_DATA` (ignoring unexpanded `${PLUGIN_DATA}`) -> `~/.antigravity-overleaf/` (mode `0700`).
- **Registry (`<dataDir>/projects.json`):** Stores per-project alias, projectId, gitUrl, persistent `mode` (`read-only` default), `authMode`, `tokenEnvVar`, `aiColor`, `mainFile`, `addedAt`.
- **Credentials & Host Scoping:** `auth.json` declares an optional `overleaf` API-key provider for `git.overleaf.com` (`OVERLEAF_GIT_TOKEN`). Token resolution order: env var -> `<dataDir>/credentials.json` (`0600`) -> host Git credential helper. `OVERLEAF_GIT_TOKEN` is strictly scoped to `git.overleaf.com` and passed via ephemeral `GIT_ASKPASS` (`0700`, unlinked in `finally`, `GIT_TERMINAL_PROMPT=0`). Secrets are redacted from all error output.

### 5.3 Read-Only-by-Default, Persistence & Approval Gates

- Newly registered projects start `read-only`. All write tools hard-fail in `read-only`.
- `overleaf_set_mode(..., mode="read-write")` persists across sessions until locked back.
- All edits and plot uploads stage locally and return unified diffs / asset summaries; `overleaf_push` requires `approvedByUser: true`, non-empty `commitMessage`, and zero remote drift.
- `overleaf_pull` supports `strategy: "abort"` (default) and `"stash_and_pull"` for non-destructive reconciliation with structured conflict reporting.
- Standard MCP Tool Annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) declared on all tools.

### 5.4 Opt-In LLM Colored Edits ("AI Color Mode")

- Off by default. Uses sentinel-bounded preamble block (`% >>> antigravity-overleaf-ai-color` ... `% <<< antigravity-overleaf-ai-color`) defining `\definecolor{aieditcolor}{HTML}{1D4ED8}` and `\providecommand{\aiedit}[1]{{\color{aieditcolor}#1}}`, adding `\usepackage{xcolor}` only if no uncommented `xcolor` import exists.
- `overleaf_edit_file(..., colorEdits: true)` ensures preamble setup and lints/validates `\aiedit{...}` spans (balanced braces, rejects structural wraps like `\section`, `\begin{figure}`, `\label`, or table cell `&`/`\\`).
- `overleaf_manage_ai_edits` supports `list`, `accept` (balanced-brace unwrap + preamble cleanup when none remain), and `toggle_visibility`.

### 5.5 Plot & Figure Uploading

- `overleaf_upload_asset` copies local `.png`, `.pdf`, `.svg`, `.jpg`, `.jpeg`, `.eps`, `.tikz`, `.csv` files into detected figures dir (`\graphicspath`, `figures/`, `figs/`, `images/`), warns > 10 MB, hard-caps 50 MB, and returns a ready `\includegraphics` path.
- Free Browser mode uploads via Overleaf's Upload dialog after staging in `browser_sandbox/uploads/` and explicit user approval; Free ZIP mode copies into local figures folder.

### 5.6 Free-Plan Workflows

- Browser subagent workflow (`https://www.overleaf.com/project`, native login, read-only by default, approval-gated edits & plot uploads) and Local/ZIP export-import workflow, both sharing AI Color Mode and safety rules.
