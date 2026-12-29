# AI Color Mode LaTeX Reference (`\aiedit{...}`)

This reference documents the exact sentinel preamble, color presets, linter constraints, and LaTeX edge-case patterns used by the Overleaf plugin when AI Color Mode is enabled.

## 1. Preamble Block Managed by the Plugin

When `colorEdits: true` is passed to `overleaf_edit_file` or `overleaf_write_file` (or when setting up AI Color Mode manually in Free Browser/ZIP workflows), the plugin maintains a sentinel-bounded block immediately before `\begin{document}` in the main `.tex` file:

```latex
% >>> antigravity-overleaf-ai-color
\usepackage{xcolor}
\definecolor{aieditcolor}{HTML}{1D4ED8}
\providecommand{\aiedit}[1]{{\color{aieditcolor}#1}}
% <<< antigravity-overleaf-ai-color
```

- Using `{\color{aieditcolor}#1}` inside a group (instead of `\textcolor`) allows multi-paragraph prose and inline math safely across paragraphs and engines (`pdflatex`, `xelatex`, `lualatex`).
- Using `\providecommand` avoids overriding an author's own custom `\aiedit` macro if one already exists.
- Never edit or remove the `% >>> antigravity-overleaf-ai-color` / `% <<< antigravity-overleaf-ai-color` sentinel comments; the server relies on them to update colors, toggle visibility, and clean up the preamble when all edits are accepted.

## 2. Color Presets

| Preset | Hex |
| :--- | :--- |
| `blue` (default) | `#1D4ED8` |
| `teal` | `#0F766E` |
| `purple` | `#7E22CE` |
| `red` | `#B91C1C` |
| `orange` | `#C2410C` |
| `green` | `#15803D` |

Custom 6-digit hex strings (`#RRGGBB`) are also supported.

To switch colors in Git MCP mode, pass `color` (e.g., `"teal"` or `"#0D9488"`) on a `colorEdits: true` call to `overleaf_edit_file` or `overleaf_write_file`. The plugin updates `\definecolor{aieditcolor}{HTML}{...}` in place.

## 3. Avoiding `xcolor` Option Clashes

`Option clash for package xcolor` happens when `xcolor` is loaded twice with conflicting options (for example, `\usepackage[table,dvipsnames]{xcolor}` followed by `\usepackage{xcolor}`).

- The plugin scans the uncommented preamble for `\usepackage[...]{xcolor}` or `\RequirePackage[...]{xcolor}` (including comma-separated lists like `\usepackage{graphicx,xcolor}`) and omits `\usepackage{xcolor}` from the sentinel block if `xcolor` is already imported.
- **Document classes that load `xcolor` implicitly (e.g., `beamer`, some journal classes):** Because the class itself loads `xcolor` rather than an explicit `\usepackage{xcolor}`, check Overleaf's compile log after inserting the block. If an option clash occurs, pass options to the document class (e.g., `\documentclass[table]{beamer}`) or remove the redundant `\usepackage{xcolor}` line inside the sentinel block.

## 4. Forbidden Inside `\aiedit{...}` (Enforced by Linter)

The MCP server rejects any write with `colorEdits: true` if a `\aiedit{...}` span has unbalanced braces or contains any of the following structural constructs:

- **Sectioning commands:** `\part`, `\chapter`, `\section`, `\subsection`, `\subsubsection`, `\paragraph`, `\subparagraph`
- **Structure & cross-ref commands:** `\label`, `\caption`, `\item`
- **Preamble & include commands:** `\documentclass`, `\usepackage`, `\RequirePackage`, `\input`, `\include`, `\subfile`
- **Bibliography commands:** `\bibliography`, `\bibliographystyle`, `\addbibresource`
- **Environments:** `\begin{...}` and `\end{...}`
- **Table/line delimiters:** `&` and `\\`

## 5. Safe Patterns for Common LaTeX Edge Cases

### Prose & Multiple Paragraphs
```latex
% Good
\aiedit{First revised sentence.

Second revised paragraph with \emph{emphasis}.}
```

### Headings & PDF Bookmarks
Never wrap `\section{...}` inside `\aiedit{...}`. Wrap only the title text — and if `hyperref` is loaded, use `\texorpdfstring` so PDF bookmarks do not show raw color commands:
```latex
% Bad (rejected by linter)
\aiedit{\section{Evaluation Setup}}

% Good (without hyperref)
\section{\aiedit{Evaluation Setup}}

% Good (with hyperref)
\section{\texorpdfstring{\aiedit{Evaluation Setup}}{Evaluation Setup}}
```

### Citations & Cross-References
Citations (`\cite`, `\citep`, `\citet`) and references (`\ref`, `\eqref`, `\autoref`, `\cref`) are safe inside `\aiedit{...}`. Keep `\label{...}` outside `\aiedit{...}`:
```latex
% Good
\aiedit{As shown by \citet{smith2024} in Table~\ref{tab:main}, accuracy improves by 3.2\%.}
```

### Inline & Display Math
Inline math works inside `\aiedit{...}`. For display equations, never wrap `\begin{equation}...\end{equation}` or `\begin{align}...\end{align}`; either color the surrounding prose or put `\aiedit{...}` inside a single equation line (without `&` or `\\`):
```latex
% Bad (rejected by linter)
\aiedit{\begin{equation}
  \mathcal{L} = \sum_i (y_i - \hat{y}_i)^2
\end{equation}}

% Good
\begin{equation}
  \aiedit{\mathcal{L} = \sum_i (y_i - \hat{y}_i)^2}
  \label{eq:loss}
\end{equation}
```

### Tables
Never wrap `&` or `\\` or `\begin{tabular}...\end{tabular}`. Highlight individual cell contents instead:
```latex
% Good
Baseline & \aiedit{89.4} & \aiedit{0.84} \\
Proposed & \aiedit{\textbf{93.1}} & \aiedit{\textbf{0.91}} \\
```

### Figures & Captions
Never wrap `\begin{figure}...\end{figure}` or `\caption{...}`. Wrap only the caption text, and keep `\label{fig:...}` outside `\caption`:
```latex
% Good
\begin{figure}[htbp]
  \centering
  \includegraphics[width=\linewidth]{figures/loss.pdf}
  \caption{\aiedit{Training and validation loss curves over 100 epochs.}}
  \label{fig:loss}
\end{figure}
```

### Lists (`itemize` / `enumerate`)
Never wrap `\item`. Wrap the prose after each `\item`:
```latex
% Good
\begin{itemize}
  \item \aiedit{Reduces peak memory usage by 28\%.}
  \item \aiedit{Preserves zero-shot accuracy across all benchmarks.}
\end{itemize}
```

### Trailing `%` Comments
A `%` comment on the final line inside `\aiedit{...}` would comment out the closing `}` unless followed by a newline:
```latex
% Bad (comments out closing brace!)
\aiedit{Revised sentence % TODO check number}

% Good
\aiedit{Revised sentence % TODO check number
}
```
(`autoWrapPlainProse: true` inserts this trailing newline automatically.)

## 6. Toggling Visibility & Accepting Edits

- **Temporarily hide colors (e.g., for submission check):**
  `overleaf_manage_ai_edits(alias, action: "toggle_visibility", visible: false)` changes the macro inside the sentinel block to:
  ```latex
  \providecommand{\aiedit}[1]{#1}
  ```
  Pass `visible: true` to switch back to:
  ```latex
  \providecommand{\aiedit}[1]{{\color{aieditcolor}#1}}
  ```
- **Accept / unwrap edits:**
  `overleaf_manage_ai_edits(alias, action: "accept", path?, indices?)` removes `\aiedit{...}` wrappers while preserving exact inner text (including nested braces). When zero spans remain project-wide, the sentinel preamble block is removed automatically. Any user-authored `\usepackage{xcolor}` outside the sentinel block is preserved.

## 7. Optional Deletion Markup (`\aidel{...}`)

The MCP server manages `\aiedit{...}` (additions/replacements) automatically. If an author also wants strikethrough tracking for deleted prose during review, they can **optionally** add a manual `\aidel` helper alongside the sentinel block (outside the sentinel markers so automatic cleanup won't disturb it):

```latex
\usepackage[normalem]{ulem}
\providecommand{\aidel}[1]{{\color{red}\sout{#1}}}
```

- Always pass `[normalem]` to `ulem` so `\emph{...}` continues to italicize instead of underlining.
- Avoid putting `\cite`, display math, or structural commands inside `\sout{...}` (use `\mbox{\cite{...}}` or keep deletions plain prose).
- Remove `\aidel{...}` spans explicitly once the author approves the final text; `overleaf_manage_ai_edits` does not automatically detect or unwrap `\aidel`.
