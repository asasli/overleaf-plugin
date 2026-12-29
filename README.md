# Overleaf Plugin for Antigravity, Claude Code & Codex

Read, review, edit, highlight LLM-authored prose in color, and upload plots to **Overleaf** LaTeX projects safely from **Google Antigravity**, **Claude Code / Claude Desktop**, and **OpenAI Codex**.

- **Paid / Institutional / Server Pro:** Fast local stdio MCP server (`overleaf-git`) over Overleaf's official Git bridge (`git.overleaf.com` or self-hosted Git URL). Works identically across Antigravity, Claude Code, Claude Desktop, and Codex.
- **Free Overleaf accounts:** Safe workflows using Antigravity's built-in **Browser** subagent (native login) or **Local / ZIP** export–import (works on every agent).
- **Safety first:** Read-only by default across every mode, explicit user approval before unlocking writes, uploading plots, or pushing commits, zero `overleaf_session2` cookie scraping, and zero external npm dependencies.

## Feature Matrix

| Capability | Paid / Institutional / Self-Hosted (Git MCP) | Free (Browser Mode) | Free (ZIP Mode) |
| :--- | :--- | :--- | :--- |
| Read files & LaTeX structure | Fast local clone (`overleaf_get_structure`, `overleaf_read_file`) | Live Overleaf web editor | Unzipped local copy |
| Multi-project support | Registered aliases in `projects.json` | Switch projects on dashboard | Multiple local folders |
| Read-only by default | Enforced in MCP server (`mode: "read-only"`) | Enforced by plugin rules | Enforced by plugin rules |
| Approval-gated writes / pushes | Persistent `overleaf_set_mode` + `overleaf_push(approvedByUser: true)` | Show diff & confirm before typing | Local diff & manual/approved re-upload |
| Opt-in AI Color Mode (`\aiedit{...}`) | Auto-preamble + structural linter + `overleaf_manage_ai_edits` | Manual via `ai-color-latex.md` | Manual via `ai-color-latex.md` |
| Plot & figure uploading | `overleaf_upload_asset` + auto figures dir (from `\graphicspath`) + snippet | Browser Upload dialog (`browser_sandbox/uploads/`) | Copy into local figures folder |

## Requirements

- **Node.js >= 18** (zero npm packages to install; pure ESM standard library).
- **Git** installed on `PATH` (for Paid / Institutional / Self-Hosted Git MCP mode).

## Installation (Antigravity, Claude Code, Claude Desktop & Codex)

### Google Antigravity
- **Marketplace:** Install **Overleaf** from **Plugins → Marketplace** (or install locally with `agy plugin install ./overleaf-plugin` / copy into `~/.gemini/config/plugins/overleaf`).
- Uses root `plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, and `skills/overleaf/`.

### Claude Code
Clone the repository and load it directly as a Claude Code plugin (uses `.claude-plugin/plugin.json`, `.mcp.json`, and `skills/overleaf/`):
```bash
git clone https://github.com/asasli/overleaf-plugin.git ~/.claude/plugins/overleaf-plugin
claude --plugin-dir ~/.claude/plugins/overleaf-plugin
```
Or register the MCP server standalone:
```bash
claude mcp add overleaf-git -- node ~/.claude/plugins/overleaf-plugin/server/index.mjs
```

### Claude Desktop
Add to `claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "overleaf-git": {
      "command": "node",
      "args": ["/absolute/path/to/overleaf-plugin/server/index.mjs"]
    }
  }
}
```

### OpenAI Codex
Uses `.codex-plugin/plugin.json`, `.codex-plugin/mcp.json`, `skills/overleaf/`, and `rules/AGENTS.md`. Clone the repo and register the MCP server in `~/.codex/config.toml` (and symlink `skills/overleaf` into `~/.codex/skills/` or `.agents/skills/` if not loading via a Codex marketplace):
```toml
[mcp_servers.overleaf-git]
command = "node"
args = ["/absolute/path/to/overleaf-plugin/server/index.mjs"]
```

## Paid / Institutional / Self-Hosted Git Setup

1. Generate a Git Authentication Token (`olp_...`) in Overleaf Account Settings (`https://www.overleaf.com/user/settings`) under **Git Integration**.
2. Save your token **once** in `~/.antigravity-overleaf/credentials.json` (mode `0600`, typing hidden, never pasted into chat) — this shared file works automatically across **Antigravity, Claude Code, Claude Desktop, and Codex**:
   ```bash
   printf "Enter OVERLEAF_GIT_TOKEN (typing hidden): " && read -rs val && echo && mkdir -p "$HOME/.antigravity-overleaf" && umask 077 && node -e 'const fs=require("fs"); const p=process.env.HOME+"/.antigravity-overleaf/credentials.json"; fs.writeFileSync(p, JSON.stringify({OVERLEAF_GIT_TOKEN: process.argv[1].trim()}, null, 2)+"\n", {mode:0o600}); console.log("Saved to", p, "(len:", process.argv[1].trim().length, ")");' "$val" && unset val
   ```
   - Alternatively, export `OVERLEAF_GIT_TOKEN` in your environment, or store it in `<PLUGIN_DATA>/credentials.json` (mode `0600`, e.g., `~/.gemini/antigravity/plugin_data/overleaf/credentials.json`).
   - For self-hosted Overleaf / Server Pro remotes, leave `authMode` as `"credential-helper"` (the default for non-`git.overleaf.com` hosts); `OVERLEAF_GIT_TOKEN` is **never** sent to custom hosts.
3. Persistent plugin state lives in:
   `OVERLEAF_DATA_DIR` → expanded `PLUGIN_DATA` → `~/.antigravity-overleaf/` (mode `0700`).
4. Register a project in read-only mode using its URL, 24-hex ID, or custom Git URL:
   - `"Register my Overleaf paper https://www.overleaf.com/project/<24-hex-id> as my-paper in read-only mode."`

### Security & Safety Model

- Every newly added project starts in `"read-only"` mode; write tools hard-fail until unlocked.
- Calling `overleaf_set_mode(alias, "read-write")` persists in `projects.json` across sessions until locked back to `"read-only"`.
- `overleaf_push` requires `"read-write"` mode, `approvedByUser: true`, a non-empty `commitMessage`, and zero remote drift (never force-pushes).
- Tokens are passed via an ephemeral `GIT_ASKPASS` script (`0700`, deleted immediately after each Git command, `GIT_TERMINAL_PROMPT=0`) scoped strictly to `git.overleaf.com`, and redacted from all error messages.
- Never paste or store `overleaf_session2` browser cookies.

## Free Overleaf Setup (No Paid Plan Required)

Free `overleaf.com` accounts do not have official Git access. Skip the Git token step above and ask Antigravity to use one of two workflows (documented in [skills/overleaf/references/free-workflows.md](skills/overleaf/references/free-workflows.md)):

- **Browser Mode:** Opens `https://www.overleaf.com/project` in Antigravity's built-in browser subagent. You sign in natively (SSO/MFA supported), review files read-only, approve any live edits after seeing a diff, and approve plot uploads (staged into `<Artifact Directory Path>/browser_sandbox/uploads/<filename>` for Overleaf's Upload dialog).
- **ZIP Mode:** Download **Menu → Download → Source** from Overleaf, edit and diff locally (optionally tracked in a local Git snapshot), stage plots in your figures folder, and upload modified files back into Overleaf (preserving history and comments) or import as a new project ZIP.

## Opt-In AI Color Mode (`\aiedit{...}`)

AI Color Mode is **off by default**. When you ask Antigravity to color its edits so you can spot and revise them in the PDF:

1. It inserts a sentinel-bounded block before `\begin{document}` in your main `.tex` file (skipping `\usepackage{xcolor}` if you already load `xcolor`):
   ```latex
   % >>> antigravity-overleaf-ai-color
   \usepackage{xcolor}
   \definecolor{aieditcolor}{HTML}{1D4ED8}
   \providecommand{\aiedit}[1]{{\color{aieditcolor}#1}}
   % <<< antigravity-overleaf-ai-color
   ```
2. Edits passed with `colorEdits: true` are linted before writing to block unbalanced braces and structural commands (`\section`, `\begin{...}`, `\label`, `\caption`, `\item`, `&`, `\\`).
3. Supported color presets: `blue` (`#1D4ED8`), `teal` (`#0F766E`), `purple` (`#7E22CE`), `red` (`#B91C1C`), `orange` (`#C2410C`), `green` (`#15803D`), or any `#RRGGBB` hex code.
4. Manage edits with `overleaf_manage_ai_edits`:
   - `action: "list"` — list all `\aiedit{...}` spans (works in `read-only` mode).
   - `action: "toggle_visibility", visible: false | true` — temporarily render plain text in the PDF without deleting markers.
   - `action: "accept"` — unwrap all spans (or specific 0-based `indices` in `path`) and automatically remove the sentinel block when zero spans remain project-wide.

See [skills/overleaf/references/ai-color-latex.md](skills/overleaf/references/ai-color-latex.md) for headings (`\texorpdfstring`), citations, math, tables, figures, `xcolor` clashes (`beamer`), and optional `\aidel` deletion tracking.

## Plot & Figure Uploading

Stage local plots/figures (`.png`, `.pdf`, `.svg`, `.jpg`, `.jpeg`, `.eps`, `.tikz`, `.csv`) with `overleaf_upload_asset`:

- Auto-detects the figures directory from `\graphicspath` or existing `figures/`, `figs/`, `images/`, or `img/` directories.
- Warns above **10 MB** and enforces a **50 MB** hard cap.
- Returns both `\includegraphics[width=...]{...}` and a ready `\begin{figure}[htbp]` snippet (wrap caption prose inside `\caption{\aiedit{...}}` when AI Color Mode is active).
- Changes stay local until you inspect `overleaf_diff` and approve `overleaf_push`.

## MCP Tool Reference (`overleaf-git`)

| Tool | Access | Purpose |
| :--- | :--- | :--- |
| `overleaf_list_projects` | Read-only | List registered projects, modes, auth modes, and clone status. |
| `overleaf_add_project` | Registry write | Register & clone a project by URL, 24-hex ID, or custom Git URL (starts `read-only`). |
| `overleaf_remove_project` | Destructive | Unregister a project and optionally delete its local clone. |
| `overleaf_set_mode` | Mode toggle | Persist `"read-only"` or `"read-write"` in `projects.json`. |
| `overleaf_pull` | Sync | Fetch/pull updates (`strategy`: `"abort"` or `"stash_and_pull"`). |
| `overleaf_list_files` | Read-only | List repository files (excluding `.git` and `node_modules`). |
| `overleaf_read_file` | Read-only | Read UTF-8 text files with optional `startLine` / `endLine`. |
| `overleaf_get_structure` | Read-only | Detect `mainFile`, `figuresDir`, sections, includes, and `.bib` files. |
| `overleaf_diff` | Read-only | Show dirty status, unified text diff, binary asset sizes, and untracked files. |
| `overleaf_edit_file` | Read-write | Apply targeted replacement with optional `colorEdits`, `color`, `autoWrapPlainProse`. |
| `overleaf_write_file` | Read-write | Create or overwrite a file locally with optional AI Color Mode validation. |
| `overleaf_upload_asset` | Read-write | Stage a local plot/figure and return `\includegraphics` and figure snippets. |
| `overleaf_discard_changes` | Read-write | Revert tracked edits and delete untracked files (including staged plots). |
| `overleaf_manage_ai_edits` | List / RW | `list` (read-only), `accept` (RW), or `toggle_visibility` (RW) for `\aiedit{...}` spans. |
| `overleaf_push` | Read-write + Approval | Commit and push when `approvedByUser: true` and zero remote drift. |

## Development & Tests

Run the full offline test suite (no external packages required):

```bash
npm test
```

## Marketplace Submission Checklist

1. Confirm all tests pass with zero failures: `npm test`.
2. Confirm no secrets, local clones, or `.env` files are tracked in Git.
3. Validate the plugin bundle strictly with the Antigravity CLI:
   ```bash
   agy plugin validate --strict
   ```
4. Verify `plugin.json` contains only supported top-level keys (`name`, `displayName`, `version`, `description`, `logo`, `suggestedPrompts`, `author`, `homepage`, `repository`, `disabled`), a lowercase kebab-case `name` (`overleaf`), and a valid 1:1 square `assets/logo.svg` with clean contrast on light and dark themes.
5. Push the plugin bundle to a public GitHub repository (with `README.md`, `LICENSE`, `plugin.json`, `mcp_config.json`, `package.json`, `assets/`, `rules/`, `skills/`, and `server/`).
6. Submit the GitHub repository URL and plugin metadata through the Antigravity Agent Marketplace submission form.
