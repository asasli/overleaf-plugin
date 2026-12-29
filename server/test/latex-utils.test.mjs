import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AI_COLOR_PRESETS,
  resolveAiColorHex,
  detectMainTexFile,
  detectFiguresDir,
  parseLatexStructure,
  ensureAiColorPreamble,
  findAiEdits,
  lintAiEditContent,
  isPlainProse,
  wrapPlainProse,
  acceptAiEdits,
  toggleAiColorVisibility,
  removeAiColorPreambleIfUnused,
} from "../latex-utils.mjs";

const tempDirs = [];

function makeTempRepo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "overleaf-latex-test-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf8");
  }
  return dir;
}

after(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("AI color presets and resolver", () => {
  it("exports the exact required preset hex values", () => {
    assert.deepEqual(AI_COLOR_PRESETS, {
      blue: "#1D4ED8",
      teal: "#0F766E",
      purple: "#7E22CE",
      red: "#B91C1C",
      orange: "#C2410C",
      green: "#15803D",
    });
  });

  it("resolves default, preset names, and hex strings to uppercase 6-digit hex without #", () => {
    assert.deepEqual(resolveAiColorHex(), { name: "blue", hex: "1D4ED8" });
    assert.deepEqual(resolveAiColorHex("teal"), { name: "teal", hex: "0F766E" });
    assert.deepEqual(resolveAiColorHex("  PURPLE "), { name: "purple", hex: "7E22CE" });
    assert.deepEqual(resolveAiColorHex("#0f766e"), { name: "teal", hex: "0F766E" });
    assert.deepEqual(resolveAiColorHex("1a2b3c"), { name: "#1A2B3C", hex: "1A2B3C" });
    assert.deepEqual(resolveAiColorHex("#ff00aa"), { name: "#FF00AA", hex: "FF00AA" });
    assert.throws(() => resolveAiColorHex("chartreuse"), /color/i);
    assert.throws(() => resolveAiColorHex("#12345"), /color/i);
  });
});

describe("detectMainTexFile, detectFiguresDir, and parseLatexStructure", () => {
  it("detects main.tex, parses sections/includes/bibFiles, and resolves graphicspath", () => {
    const repo = makeTempRepo({
      "main.tex": [
        "\\documentclass{article}",
        "\\graphicspath{{figs/}{img/}}",
        "\\begin{document}",
        "% \\section{Commented Out}",
        "\\section{Introduction}",
        "\\input{sections/intro}",
        "\\section[Methods Short]{Methods with \\textbf{Details}}",
        "\\begin{verbatim}",
        "\\section{Not A Section}",
        "\\input{sections/missing}",
        "\\end{verbatim}",
        "\\bibliography{refs,extra.bib}",
        "\\end{document}",
      ].join("\n"),
      "sections/intro.tex": [
        "\\subsection{Motivation}",
        "Some prose here.",
        "\\subsubsection*{Scope}",
      ].join("\n"),
      "chapters/standalone.tex": [
        "\\documentclass{article}",
        "\\begin{document}",
        "Nested doc",
        "\\end{document}",
      ].join("\n"),
      "refs.bib": "@article{k, title={T}}\n",
      "figs/plot.png": "PNG",
      "figures/old.png": "PNG",
    });

    assert.equal(detectMainTexFile(repo), "main.tex");
    assert.equal(detectMainTexFile(repo, "chapters/standalone.tex"), "chapters/standalone.tex");
    assert.equal(detectMainTexFile(repo, "../outside.tex"), "main.tex");

    const mainContent = fs.readFileSync(path.join(repo, "main.tex"), "utf8");
    assert.equal(detectFiguresDir(repo, mainContent), "figs");

    const structure = parseLatexStructure(repo);
    assert.equal(structure.mainFile, "main.tex");
    assert.equal(structure.figuresDir, "figs");
    assert.deepEqual(structure.includes, [
      { from: "main.tex", target: "sections/intro.tex", line: 6 },
    ]);
    assert.deepEqual(structure.sections, [
      { file: "main.tex", level: "section", title: "Introduction", line: 5 },
      { file: "sections/intro.tex", level: "subsection", title: "Motivation", line: 1 },
      { file: "sections/intro.tex", level: "subsubsection", title: "Scope", line: 3 },
      { file: "main.tex", level: "section", title: "Methods with \\textbf{Details}", line: 7 },
    ]);
    assert.deepEqual(structure.bibFiles, ["refs.bib", "extra.bib"]);
  });

  it("ignores commented \\documentclass and handles include cycles safely", () => {
    const repo = makeTempRepo({
      "notes.tex": "% \\documentclass{article}\n% \\begin{document}\nJust notes\n",
      "paper.tex": "\\documentclass{article}\n\\begin{document}\n\\input{a}\n\\addbibresource{lit.bib}\n\\end{document}\n",
      "a.tex": "\\section{A}\n\\input{b}\n",
      "b.tex": "\\section{B}\n\\input{a}\n",
    });

    assert.equal(detectMainTexFile(repo), "paper.tex");
    const structure = parseLatexStructure(repo);
    assert.equal(structure.mainFile, "paper.tex");
    assert.deepEqual(structure.sections, [
      { file: "a.tex", level: "section", title: "A", line: 1 },
      { file: "b.tex", level: "section", title: "B", line: 1 },
    ]);
    assert.deepEqual(structure.bibFiles, ["lit.bib"]);
  });

  it("falls back to existing figures/ or images/ and defaults to figures", () => {
    const withFigures = makeTempRepo({
      "main.tex": "\\documentclass{article}\n\\begin{document}\n\\end{document}\n",
      "figures/a.pdf": "PDF",
      "images/b.pdf": "PDF",
    });
    assert.equal(detectFiguresDir(withFigures), "figures");

    const withImages = makeTempRepo({
      "main.tex": "\\documentclass{article}\n\\begin{document}\n\\end{document}\n",
      "images/b.pdf": "PDF",
    });
    assert.equal(detectFiguresDir(withImages), "images");

    const withNone = makeTempRepo({
      "main.tex": "\\documentclass{article}\n\\begin{document}\n\\end{document}\n",
    });
    assert.equal(detectFiguresDir(withNone), "figures");
  });

  it("returns null mainFile when no .tex file has documentclass", () => {
    const repo = makeTempRepo({
      "snippet.tex": "\\section{Only a fragment}\n",
    });
    assert.equal(detectMainTexFile(repo), null);
    assert.deepEqual(parseLatexStructure(repo), {
      mainFile: null,
      figuresDir: "figures",
      sections: [],
      includes: [],
      bibFiles: [],
    });
  });

  it("ignores unsafe traversal paths in graphicspath", () => {
    const repo = makeTempRepo({
      "main.tex": "\\documentclass{article}\n\\graphicspath{{../secret/}{./assets/plots/}}\n\\begin{document}\n\\end{document}\n",
    });
    assert.equal(detectFiguresDir(repo), "assets/plots");
  });
});

describe("ensureAiColorPreamble", () => {
  it("inserts \\usepackage{xcolor} and sentinel block before \\begin{document} when absent", () => {
    const input = [
      "\\documentclass{article}",
      "\\begin{document}",
      "Hello world.",
      "\\end{document}",
      "",
    ].join("\n");

    const res = ensureAiColorPreamble(input);
    assert.equal(res.changed, true);
    assert.equal(res.addedXcolor, true);
    assert.equal(res.colorHex, "1D4ED8");

    const startIdx = res.content.indexOf("% >>> antigravity-overleaf-ai-color");
    const endIdx = res.content.indexOf("% <<< antigravity-overleaf-ai-color");
    const beginDocIdx = res.content.indexOf("\\begin{document}");
    assert.ok(startIdx >= 0);
    assert.ok(endIdx > startIdx);
    assert.ok(endIdx < beginDocIdx);

    const sentinelBlock = res.content.slice(startIdx, endIdx);
    assert.match(sentinelBlock, /\\usepackage\{xcolor\}/);
    assert.match(sentinelBlock, /\\definecolor\{aieditcolor\}\{HTML\}\{1D4ED8\}/);
    assert.match(sentinelBlock, /\\providecommand\{\\aiedit\}\[1\]\{\{\\color\{aieditcolor\}#1\}\}/);
  });

  it("does NOT insert \\usepackage{xcolor} when uncommented \\usepackage[dvipsnames]{xcolor} exists", () => {
    const input = [
      "\\documentclass{article}",
      "\\usepackage[dvipsnames]{xcolor}",
      "\\begin{document}",
      "Hello.",
      "\\end{document}",
    ].join("\n");

    const res = ensureAiColorPreamble(input);
    assert.equal(res.changed, true);
    assert.equal(res.addedXcolor, false);
    assert.equal(res.colorHex, "1D4ED8");
    const xcolorMatches = res.content.match(/\\usepackage(?:\[[^\]]*\])?\{xcolor\}/g);
    assert.equal(xcolorMatches.length, 1);
    assert.equal(xcolorMatches[0], "\\usepackage[dvipsnames]{xcolor}");
  });

  it("does NOT insert \\usepackage{xcolor} when listed in comma-separated usepackage or RequirePackage", () => {
    const input = [
      "\\documentclass{article}",
      "\\RequirePackage{amsmath, xcolor, graphicx}",
      "\\begin{document}",
      "Hello.",
      "\\end{document}",
    ].join("\n");

    const res = ensureAiColorPreamble(input);
    assert.equal(res.addedXcolor, false);
    assert.doesNotMatch(res.content, /\\usepackage\{xcolor\}/);
  });

  it("DOES insert \\usepackage{xcolor} when the only occurrence is commented out", () => {
    const input = [
      "\\documentclass{article}",
      "% \\usepackage{xcolor}",
      "\\begin{document}",
      "Hello.",
      "\\end{document}",
    ].join("\n");

    const res = ensureAiColorPreamble(input);
    assert.equal(res.changed, true);
    assert.equal(res.addedXcolor, true);
    const startIdx = res.content.indexOf("% >>> antigravity-overleaf-ai-color");
    const endIdx = res.content.indexOf("% <<< antigravity-overleaf-ai-color");
    assert.match(res.content.slice(startIdx, endIdx), /\\usepackage\{xcolor\}/);
  });

  it("updates existing sentinel block color idempotently when called again with teal", () => {
    const base = [
      "\\documentclass{article}",
      "\\begin{document}",
      "Hello.",
      "\\end{document}",
    ].join("\n");

    const first = ensureAiColorPreamble(base, "blue");
    const second = ensureAiColorPreamble(first.content, "teal");
    assert.equal(second.changed, true);
    assert.equal(second.addedXcolor, false);
    assert.equal(second.colorHex, "0F766E");
    assert.match(second.content, /\\definecolor\{aieditcolor\}\{HTML\}\{0F766E\}/);
    assert.doesNotMatch(second.content, /1D4ED8/);
    assert.equal(second.content.match(/% >>> antigravity-overleaf-ai-color/g).length, 1);
    assert.equal(second.content.match(/\\usepackage\{xcolor\}/g).length, 1);

    const third = ensureAiColorPreamble(second.content, "teal");
    assert.equal(third.changed, false);
    assert.equal(third.addedXcolor, false);
    assert.equal(third.content, second.content);
  });

  it("ignores commented \\begin{document} when placing the preamble block", () => {
    const input = [
      "\\documentclass{article}",
      "% \\begin{document}",
      "\\usepackage{amsmath}",
      "\\begin{document}",
      "Hi",
      "\\end{document}",
    ].join("\n");

    const res = ensureAiColorPreamble(input);
    const realBegin = res.content.indexOf("\n\\begin{document}");
    const sentinelEnd = res.content.indexOf("% <<< antigravity-overleaf-ai-color");
    assert.ok(sentinelEnd > res.content.indexOf("% \\begin{document}"));
    assert.ok(sentinelEnd < realBegin);
  });

  it("preserves hidden visibility when updating sentinel color and keeps CRLF line endings", () => {
    const input = "\\documentclass{article}\r\n\\begin{document}\r\nHi\r\n\\end{document}\r\n";
    const added = ensureAiColorPreamble(input, "blue");
    assert.ok(added.content.includes("\r\n"));
    assert.doesNotMatch(added.content, /(?<!\r)\n/);

    const hidden = toggleAiColorVisibility(added.content, false);
    const recolored = ensureAiColorPreamble(hidden.content, "teal");
    assert.match(recolored.content, /\\definecolor\{aieditcolor\}\{HTML\}\{0F766E\}/);
    assert.match(recolored.content, /\\providecommand\{\\aiedit\}\[1\]\{#1\}/);
    assert.doesNotMatch(recolored.content, /(?<!\r)\n/);

    const cleaned = removeAiColorPreambleIfUnused(recolored.content, 0);
    assert.equal(cleaned.removed, true);
    assert.doesNotMatch(cleaned.content, /(?<!\r)\n/);
  });

  it("throws when \\begin{document} is missing and no sentinel block exists", () => {
    assert.throws(() => ensureAiColorPreamble("\\section{Subfile}"), /\\begin\{document\}/);
  });
});

describe("findAiEdits and acceptAiEdits", () => {
  it("handles nested commands, escaped braces, % comments with braces, and skips verbatim/lstlisting", () => {
    const tex = [
      "\\documentclass{article}",
      "% >>> antigravity-overleaf-ai-color",
      "\\usepackage{xcolor}",
      "\\definecolor{aieditcolor}{HTML}{1D4ED8}",
      "\\providecommand{\\aiedit}[1]{{\\color{aieditcolor}#1}}",
      "% <<< antigravity-overleaf-ai-color",
      "\\begin{document}",
      "% \\aiedit{ignored comment with } brace}",
      "First \\aiedit{See \\textbf{Table~\\ref{t1}} and $x_{i}^{2}$.} end.",
      "Second \\aiedit{Set $\\{a, b\\}$ and 100\\% done.}",
      "Third \\aiedit{Before % comment with } and {",
      "after comment}",
      "\\begin{verbatim}",
      "\\aiedit{inside verbatim must be ignored}",
      "\\end{verbatim}",
      "\\begin{lstlisting}[language=TeX]",
      "\\aiedit{inside lstlisting must be ignored}",
      "\\end{lstlisting}",
      "\\\\aiedit{not a macro after line break}",
      "\\end{document}",
    ].join("\n");

    const edits = findAiEdits(tex, "main.tex");
    assert.equal(edits.length, 3);

    assert.equal(edits[0].file, "main.tex");
    assert.equal(edits[0].index, 0);
    assert.equal(edits[0].startLine, 9);
    assert.equal(edits[0].endLine, 9);
    assert.equal(edits[0].innerText, "See \\textbf{Table~\\ref{t1}} and $x_{i}^{2}$.");
    assert.equal(
      tex.slice(edits[0].startOffset, edits[0].endOffset),
      "\\aiedit{See \\textbf{Table~\\ref{t1}} and $x_{i}^{2}$.}",
    );

    assert.equal(edits[1].index, 1);
    assert.equal(edits[1].innerText, "Set $\\{a, b\\}$ and 100\\% done.");

    assert.equal(edits[2].index, 2);
    assert.equal(edits[2].startLine, 11);
    assert.equal(edits[2].endLine, 12);
    assert.equal(edits[2].innerText, "Before % comment with } and {\nafter comment");
    assert.equal(edits[2].preview, "Before % comment with } and { after comment");

    // Accept only index 1
    const partial = acceptAiEdits(tex, [1]);
    assert.equal(partial.acceptedCount, 1);
    assert.equal(partial.remainingCount, 2);
    assert.ok(partial.content.includes("Second Set $\\{a, b\\}$ and 100\\% done."));
    assert.ok(partial.content.includes("\\aiedit{See \\textbf{Table~\\ref{t1}} and $x_{i}^{2}$.}"));
    assert.ok(partial.content.includes("\\aiedit{inside verbatim must be ignored}"));

    // Accept all remaining
    const all = acceptAiEdits(partial.content);
    assert.equal(all.acceptedCount, 2);
    assert.equal(all.remainingCount, 0);
    assert.equal(findAiEdits(all.content, "main.tex").length, 0);
    assert.ok(all.content.includes("First See \\textbf{Table~\\ref{t1}} and $x_{i}^{2}$. end."));
    assert.ok(all.content.includes("Third Before % comment with } and {\nafter comment"));
    assert.ok(all.content.includes("\\aiedit{inside verbatim must be ignored}"));
    assert.ok(all.content.includes("\\aiedit{inside lstlisting must be ignored}"));
  });

  it("removes sentinel block when unused while leaving pre-existing user packages untouched", () => {
    const withAddedXcolor = ensureAiColorPreamble([
      "\\documentclass{article}",
      "\\usepackage{amsmath}",
      "\\begin{document}",
      "\\aiedit{Draft}",
      "\\end{document}",
    ].join("\n")).content;

    const stillUsed = removeAiColorPreambleIfUnused(withAddedXcolor, 1);
    assert.equal(stillUsed.removed, false);
    assert.equal(stillUsed.content, withAddedXcolor);

    const accepted = acceptAiEdits(withAddedXcolor);
    const cleaned = removeAiColorPreambleIfUnused(accepted.content, accepted.remainingCount);
    assert.equal(cleaned.removed, true);
    assert.doesNotMatch(cleaned.content, /antigravity-overleaf-ai-color/);
    assert.doesNotMatch(cleaned.content, /\\usepackage\{xcolor\}/);
    assert.match(cleaned.content, /\\usepackage\{amsmath\}/);

    const withUserXcolor = ensureAiColorPreamble([
      "\\documentclass{article}",
      "\\usepackage[dvipsnames]{xcolor}",
      "\\begin{document}",
      "Hello",
      "\\end{document}",
    ].join("\n")).content;

    const cleanedUser = removeAiColorPreambleIfUnused(withUserXcolor, 0);
    assert.equal(cleanedUser.removed, true);
    assert.doesNotMatch(cleanedUser.content, /antigravity-overleaf-ai-color/);
    assert.match(cleanedUser.content, /\\usepackage\[dvipsnames\]\{xcolor\}/);
  });

  it("throws if acceptAiEdits is asked to unwrap an unbalanced \\aiedit{ span", () => {
    assert.throws(() => acceptAiEdits("Start \\aiedit{unclosed"), /unbalanced/i);
  });

  it("handles inline \\verb and \\verb* across lint, find, accept, and structure parsing", () => {
    const withVerbBrace = "\\aiedit{Use \\verb|{| to start a group.}";
    assert.deepEqual(lintAiEditContent(withVerbBrace), { valid: true, errors: [] });
    const braceEdits = findAiEdits(withVerbBrace, "main.tex");
    assert.equal(braceEdits.length, 1);
    assert.equal(braceEdits[0].innerText, "Use \\verb|{| to start a group.");
    assert.equal(acceptAiEdits(withVerbBrace).content, "Use \\verb|{| to start a group.");

    const withVerbPercent = "\\verb|%| \\aiedit{real edit}";
    const pctEdits = findAiEdits(withVerbPercent, "main.tex");
    assert.equal(pctEdits.length, 1);
    assert.equal(pctEdits[0].innerText, "real edit");
    assert.equal(acceptAiEdits(withVerbPercent).content, "\\verb|%| real edit");

    const withVerbAiEdit = [
      "\\verb|\\aiedit{example}|",
      "\\verb*|\\aiedit{example}|",
      "\\aiedit{kept}",
    ].join("\n");
    const verbEdits = findAiEdits(withVerbAiEdit, "main.tex");
    assert.equal(verbEdits.length, 1);
    assert.equal(verbEdits[0].innerText, "kept");
    const accepted = acceptAiEdits(withVerbAiEdit);
    assert.equal(accepted.acceptedCount, 1);
    assert.equal(
      accepted.content,
      ["\\verb|\\aiedit{example}|", "\\verb*|\\aiedit{example}|", "kept"].join("\n"),
    );

    const withVerbStructural = "\\aiedit{Use \\verb|&|, \\verb|\\\\|, and \\verb|\\section{x}| safely.}";
    assert.deepEqual(lintAiEditContent(withVerbStructural), { valid: true, errors: [] });

    const withVerbCommentWrap = "Show \\verb|%| symbol.";
    assert.equal(wrapPlainProse(withVerbCommentWrap), "\\aiedit{Show \\verb|%| symbol.}");

    const repo = makeTempRepo({
      "main.tex": [
        "\\documentclass{article}",
        "\\begin{document}",
        "\\verb|\\section{Fake}|",
        "\\verb|%| \\section{Real}",
        "\\end{document}",
      ].join("\n"),
    });
    const structure = parseLatexStructure(repo);
    assert.deepEqual(structure.sections, [
      { file: "main.tex", level: "section", title: "Real", line: 4 },
    ]);

    const withNegativeCount = ensureAiColorPreamble(
      "\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n",
    ).content;
    assert.equal(removeAiColorPreambleIfUnused(withNegativeCount, -1).removed, false);
    assert.equal(removeAiColorPreambleIfUnused(withNegativeCount, Number.NaN).removed, false);
  });
});

describe("lintAiEditContent", () => {
  it("accepts valid prose, section title wrap, and caption wrap outside label", () => {
    const tex = [
      "\\section{\\aiedit{Title}}",
      "\\aiedit{Valid prose with \\emph{emphasis}, $x_{i}^{2}$, and R\\&D at 50\\%.}",
      "\\caption{\\aiedit{Plot caption}} \\label{fig:1}",
    ].join("\n");

    const res = lintAiEditContent(tex);
    assert.deepEqual(res, { valid: true, errors: [] });
  });

  it("rejects unbalanced braces in \\aiedit{unclosed", () => {
    const res = lintAiEditContent("Start \\aiedit{unclosed text");
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => /unbalanced|unclosed/i.test(e)));
  });

  it("rejects forbidden structural wraps and table separators inside \\aiedit{...}", () => {
    const cases = [
      { input: "\\aiedit{\\section{Bad}}", pattern: /\\section/ },
      { input: "\\aiedit{\\begin{figure}x\\end{figure}}", pattern: /\\begin\{figure\}/ },
      { input: "\\aiedit{\\label{sec:a}}", pattern: /\\label/ },
      { input: "\\aiedit{a & b \\\\}", pattern: /&/ },
      { input: "\\aiedit{row one \\\\ row two}", pattern: /\\\\/ },
    ];

    for (const tc of cases) {
      const res = lintAiEditContent(tc.input);
      assert.equal(res.valid, false, `Expected invalid for ${tc.input}`);
      assert.ok(
        res.errors.some((e) => tc.pattern.test(e)),
        `Expected error matching ${tc.pattern} for ${tc.input}, got: ${JSON.stringify(res.errors)}`,
      );
    }
  });

  it("reports accurate line numbers across newline before brace and skips verbatim inner body", () => {
    const res = lintAiEditContent("\\aiedit\n{\\section{Bad}}");
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.startsWith("Line 2:") && e.includes("\\section")));

    const verbRes = lintAiEditContent("\\aiedit{\\begin{verbatim}\n\\section{Fake}\n\\end{verbatim}}");
    assert.equal(verbRes.valid, false);
    assert.ok(verbRes.errors.some((e) => e.includes("\\begin{verbatim}")));
    assert.ok(!verbRes.errors.some((e) => e.includes("\\section")));
  });
});

describe("toggleAiColorVisibility", () => {
  it("flips \\providecommand{\\aiedit} between colored and hidden idempotently", () => {
    const colored = ensureAiColorPreamble([
      "\\documentclass{article}",
      "\\begin{document}",
      "\\aiedit{Hello}",
      "\\end{document}",
    ].join("\n")).content;

    const hidden = toggleAiColorVisibility(colored, false);
    assert.equal(hidden.changed, true);
    assert.equal(hidden.visible, false);
    assert.match(hidden.content, /\\providecommand\{\\aiedit\}\[1\]\{#1\}/);
    assert.doesNotMatch(hidden.content, /\\providecommand\{\\aiedit\}\[1\]\{\{\\color\{aieditcolor\}#1\}\}/);

    const hiddenAgain = toggleAiColorVisibility(hidden.content, false);
    assert.equal(hiddenAgain.changed, false);
    assert.equal(hiddenAgain.visible, false);

    const shown = toggleAiColorVisibility(hidden.content, true);
    assert.equal(shown.changed, true);
    assert.equal(shown.visible, true);
    assert.match(shown.content, /\\providecommand\{\\aiedit\}\[1\]\{\{\\color\{aieditcolor\}#1\}\}/);

    const shownAgain = toggleAiColorVisibility(shown.content, true);
    assert.equal(shownAgain.changed, false);
    assert.equal(shownAgain.visible, true);
  });
});

describe("isPlainProse and wrapPlainProse", () => {
  it("returns true for normal prose including inline formatting and math", () => {
    assert.equal(isPlainProse("This is a revised sentence."), true);
    assert.equal(isPlainProse("See \\emph{important} results for $x_i > 0$ and R\\&D."), true);
    assert.equal(isPlainProse("Text % comment with }\nnext line."), true);
    assert.equal(isPlainProse("Unbalanced {brace"), false);
    assert.equal(wrapPlainProse("Hello world."), "\\aiedit{Hello world.}");
    assert.equal(wrapPlainProse("  Hello \\emph{world} and $x$.\n"), "  \\aiedit{Hello \\emph{world} and $x$.}\n");
  });

  it("returns false for structural commands, environments, table separators, labels, or empty text", () => {
    assert.equal(isPlainProse(""), false);
    assert.equal(isPlainProse("   \n\t "), false);
    assert.equal(isPlainProse("\\section{Intro}"), false);
    assert.equal(isPlainProse("\\begin{figure}\\end{figure}"), false);
    assert.equal(isPlainProse("a & b"), false);
    assert.equal(isPlainProse("line one \\\\ line two"), false);
    assert.equal(isPlainProse("Caption \\label{fig:1}"), false);
    assert.equal(wrapPlainProse("\\section{Intro}"), "\\section{Intro}");
    assert.equal(wrapPlainProse("\\aiedit{Already wrapped}"), "\\aiedit{Already wrapped}");
  });

  it("places closing brace on next line when prose ends with an active % comment", () => {
    const withNewline = "Revised sentence. % note\n";
    const wrappedWithNewline = wrapPlainProse(withNewline);
    assert.equal(wrappedWithNewline, "\\aiedit{Revised sentence. % note\n}");
    assert.ok(!wrappedWithNewline.includes("\n\n"));
    assert.deepEqual(lintAiEditContent(wrappedWithNewline), { valid: true, errors: [] });
    assert.equal(acceptAiEdits(wrappedWithNewline).content, withNewline);
    assert.equal(wrapPlainProse(wrappedWithNewline), wrappedWithNewline);

    const withTrailingSpacesAndNewline = "Revised sentence. % note \n";
    const wrappedSpaces = wrapPlainProse(withTrailingSpacesAndNewline);
    assert.equal(wrappedSpaces, "\\aiedit{Revised sentence. % note \n}");
    assert.deepEqual(lintAiEditContent(wrappedSpaces), { valid: true, errors: [] });
    assert.equal(acceptAiEdits(wrappedSpaces).content, withTrailingSpacesAndNewline);

    const withCrlf = "Revised sentence. % note\r\n";
    const wrappedCrlf = wrapPlainProse(withCrlf);
    assert.equal(wrappedCrlf, "\\aiedit{Revised sentence. % note\r\n}");
    assert.deepEqual(lintAiEditContent(wrappedCrlf), { valid: true, errors: [] });
    assert.equal(acceptAiEdits(wrappedCrlf).content, withCrlf);

    const withoutNewline = "Revised sentence. % note";
    const wrappedWithoutNewline = wrapPlainProse(withoutNewline);
    assert.equal(wrappedWithoutNewline, "\\aiedit{Revised sentence. % note\n}");
    assert.deepEqual(lintAiEditContent(wrappedWithoutNewline), { valid: true, errors: [] });
    assert.equal(acceptAiEdits(wrappedWithoutNewline).content, "Revised sentence. % note\n");

    const commentWithBrace = "See x % note with }\n";
    const wrappedCommentBrace = wrapPlainProse(commentWithBrace);
    assert.equal(wrappedCommentBrace, "\\aiedit{See x % note with }\n}");
    assert.deepEqual(lintAiEditContent(wrappedCommentBrace), { valid: true, errors: [] });
    assert.equal(acceptAiEdits(wrappedCommentBrace).content, commentWithBrace);

    const escapedPercent = "100\\% accurate.";
    assert.equal(wrapPlainProse(escapedPercent), "\\aiedit{100\\% accurate.}");
  });
});
