# Free Overleaf Workflows (Browser & ZIP)

Free `overleaf.com` accounts do not include official Git integration (`git.overleaf.com`). Use one of the two Marketplace-safe workflows below. Never ask for or use `overleaf_session2` cookies or undocumented private Overleaf APIs.

| Need | Best Free Mode |
| :--- | :--- |
| Reading a project, making a few targeted prose edits, uploading 1–2 plots | **Browser Subagent Workflow** |
| Reading across many files, running diffs, multi-file refactors, or batch plot uploads | **Local / ZIP Export–Import Workflow** |

Both workflows follow the exact same safety rules as Paid Git mode: **read-only by default**, **explicit user approval before any edit or plot upload**, and **AI Color Mode safety** per [ai-color-latex.md](ai-color-latex.md).

---

## Workflow A: Browser Subagent (`overleaf.com`)

1. **Navigate & Native Login**
   - Delegate opening `https://www.overleaf.com/project` to the built-in browser subagent.
   - If the user is not signed in, pause and ask the user to sign in natively inside the browser pane (including SSO or MFA). Never ask for passwords, MFA codes, or session cookies.
   - Once signed in, resume the same browser subagent session so the authenticated tab is preserved.

2. **Read-Only Discovery**
   - List visible projects on the dashboard, or open the specific project requested by the user.
   - Inspect the left-hand file tree to identify the main `.tex` file (usually `main.tex`), `sections/`, `figures/` (or `\graphicspath`), and `.bib` files.
   - Read target files in read-only mode before proposing any changes.

3. **Approval-Gated Text Edits**
   - Draft the exact replacement snippet locally and show the user a clear before/after diff.
   - If AI Color Mode is requested:
     - Check whether the main `.tex` preamble already has the sentinel block from [ai-color-latex.md](ai-color-latex.md). If not, include adding that block in the approval summary (watching for `xcolor` clashes with classes like `beamer`).
     - Wrap only safe prose/inline math in `\aiedit{...}` — never wrap `\section`, `\caption`, `\label`, `\item`, `\begin{...}`, `\end{...}`, `&`, or `\\`.
   - Wait for explicit user approval before editing the live Overleaf editor.
   - Apply the approved edit carefully, trigger **Recompile** if desired, and report any LaTeX warnings or errors.

4. **Uploading Plots / Figures via Overleaf's Upload Dialog**
   - Verify the plot extension is Overleaf-friendly (`.png`, `.pdf`, `.svg`, `.jpg`, `.jpeg`, `.eps`, `.tikz`, `.csv`) and check its size (warn above 10 MB; avoid exceeding 50 MB).
   - Show the user the source file, target folder inside Overleaf (e.g., `figures/ablation.png`), file size, and proposed `\begin{figure}` snippet (with `\caption{\aiedit{...}}` only if AI Color Mode is active). Wait for explicit approval.
   - **Stage the local plot file for Antigravity's browser subagent:**
     Copy the approved local image/plot file into `<Artifact Directory Path>/browser_sandbox/uploads/<filename>` (single-segment filename only; never stage secrets or unrelated files).
   - Invoke/resume the browser subagent and pass the **bare `<filename>`** (not an absolute host path) so it can attach the file in Overleaf's **Upload** icon → **Select from your computer** dialog inside the target folder.
   - Confirm the uploaded file appears in the Overleaf file tree, then insert the approved `\begin{figure}` snippet into the target `.tex` file (if requested and approved) and recompile to verify.

5. **AI Color Mode Review & Finalization**
   - To temporarily hide colored highlights without deleting markers, change `\providecommand{\aiedit}[1]{{\color{aieditcolor}#1}}` to `\providecommand{\aiedit}[1]{#1}` in the main `.tex` preamble (after user approval) and recompile.
   - When finalizing, unwrap approved `\aiedit{...}` spans carefully and remove the sentinel preamble block once zero `\aiedit{...}` spans remain.

---

## Workflow B: Local / ZIP Export–Import

Use this workflow for large multi-file revisions, careful diffs, or uploading many plots at once.

1. **Export Project Source from Overleaf**
   - Ask the user to open the project in Overleaf and choose **Menu → Download → Source** to save `<project>.zip`, then share its local path.
   - Unzip it into a clean workspace directory.

2. **Track a Clean Baseline for Diffs (Recommended)**
   - Initialize a local-only Git snapshot (`git init && git add -A && git commit -m "baseline from overleaf"`) inside the unzipped directory (or keep a separate untouched copy) so every proposed edit can be reviewed as an exact `git diff`.

3. **Read, Edit & Stage Plots Locally**
   - Parse the main `.tex` file, `\graphicspath`, `\input`/`\include` files, and `.bib` files.
   - If AI Color Mode is requested, add the sentinel block from [ai-color-latex.md](ai-color-latex.md) to the main `.tex` preamble and follow all `\aiedit{...}` safety rules.
   - Copy approved plot assets (`.png`, `.pdf`, `.svg`, `.jpg`, `.jpeg`, `.eps`, `.tikz`, `.csv`, checking 10 MB soft / 50 MB hard limits) into the detected figures folder (`figures/`, `figs/`, `images/`, or `\graphicspath`).
   - Show the full `git diff` (plus staged asset sizes) and wait for explicit user approval before packaging or uploading.

4. **Import Changes Back into Overleaf**
   - **Recommended (preserves Overleaf history & comments):** Upload only the modified `.tex` files and new plot files via Overleaf's **Upload** button (drag-and-drop or **Select from your computer**), choosing **Overwrite** for updated files. This can also be done via the browser subagent using `<Artifact Directory Path>/browser_sandbox/uploads/<filename>` if approved.
   - **Alternative (full overhaul):** Zip the edited folder contents (without `.git/`) and import via **New Project → Upload Project** in Overleaf to review side-by-side before replacing the original.
