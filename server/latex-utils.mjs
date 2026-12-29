import fs from "node:fs";
import path from "node:path";

/**
 * Preset colors for AI-authored LaTeX edits.
 */
export const AI_COLOR_PRESETS = Object.freeze({
  blue: "#1D4ED8",
  teal: "#0F766E",
  purple: "#7E22CE",
  red: "#B91C1C",
  orange: "#C2410C",
  green: "#15803D",
});

const SENTINEL_START = "% >>> antigravity-overleaf-ai-color";
const SENTINEL_END = "% <<< antigravity-overleaf-ai-color";
const SENTINEL_BLOCK_RE =
  /^(% >>> antigravity-overleaf-ai-color[ \t]*\r?\n)([\s\S]*?)(^% <<< antigravity-overleaf-ai-color[ \t]*(?:\r?\n|$))/m;

const VERBATIM_ENVS = new Set(["verbatim", "verbatim*", "lstlisting"]);
const SECTION_COMMANDS = new Set([
  "part",
  "chapter",
  "section",
  "subsection",
  "subsubsection",
  "paragraph",
  "subparagraph",
]);
const INCLUDE_COMMANDS = new Set(["input", "include", "subfile"]);
const FORBIDDEN_AI_EDIT_COMMANDS = new Set([
  ...SECTION_COMMANDS,
  "label",
  "caption",
  "item",
  "documentclass",
  "usepackage",
  "RequirePackage",
  "input",
  "include",
  "subfile",
  "bibliography",
  "bibliographystyle",
  "addbibresource",
]);

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAIN_FILE_PRIORITY = new Map([
  ["main.tex", 0],
  ["paper.tex", 1],
  ["manuscript.tex", 1],
  ["thesis.tex", 1],
  ["root.tex", 1],
  ["article.tex", 1],
  ["ms.tex", 1],
]);
const FALLBACK_FIGURES_DIRS = ["figures", "figs", "images", "img"];
const PREVIEW_MAX_LENGTH = 120;

const PRESET_NAME_BY_HEX = new Map(
  Object.entries(AI_COLOR_PRESETS).map(([name, hex]) => [hex.slice(1).toUpperCase(), name]),
);

const MACRO_VISIBLE_RE =
  /\\providecommand\{\\aiedit\}\[1\]\{\s*\{\\color\{aieditcolor\}\s*#1\s*\}\s*\}/;
const MACRO_HIDDEN_RE = /\\providecommand\{\\aiedit\}\[1\]\{\s*#1\s*\}/;
const MACRO_VISIBLE_STR = "\\providecommand{\\aiedit}[1]{{\\color{aieditcolor}#1}}";
const MACRO_HIDDEN_STR = "\\providecommand{\\aiedit}[1]{#1}";

/**
 * Resolve a preset name or hex string into a normalized color descriptor.
 *
 * @param {string} [colorInput]
 * @returns {{ name: string, hex: string }}
 */
export function resolveAiColorHex(colorInput) {
  if (colorInput === undefined || colorInput === null) {
    return { name: "blue", hex: AI_COLOR_PRESETS.blue.slice(1).toUpperCase() };
  }
  if (typeof colorInput !== "string") {
    throw new Error(`Invalid AI edit color: expected a string, got ${typeof colorInput}.`);
  }

  const trimmed = colorInput.trim();
  if (!trimmed) {
    return { name: "blue", hex: AI_COLOR_PRESETS.blue.slice(1).toUpperCase() };
  }

  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(AI_COLOR_PRESETS, lower)) {
    return { name: lower, hex: AI_COLOR_PRESETS[lower].slice(1).toUpperCase() };
  }

  const hexMatch = trimmed.match(/^#?([0-9a-f]{6})$/i);
  if (hexMatch) {
    const hex = hexMatch[1].toUpperCase();
    return { name: PRESET_NAME_BY_HEX.get(hex) ?? `#${hex}`, hex };
  }

  const presets = Object.keys(AI_COLOR_PRESETS).join(", ");
  throw new Error(
    `Invalid AI edit color "${trimmed}". Use a preset (${presets}) or a 6-digit hex code (#RRGGBB).`,
  );
}

// ---------------------------------------------------------------------------
// Shared character-level LaTeX scanner primitives
// ---------------------------------------------------------------------------

function isAsciiLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWhitespace(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function skipLineComment(text, pos, line) {
  const len = text.length;
  let i = pos;
  let curLine = line;
  while (i < len) {
    const ch = text.charCodeAt(i);
    i += 1;
    if (ch === 10) {
      curLine += 1;
      break;
    }
  }
  return { pos: i, line: curLine };
}

function skipWhitespaceAndComments(text, pos, line) {
  const len = text.length;
  let i = pos;
  let curLine = line;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (isWhitespace(ch)) {
      if (ch === 10) curLine += 1;
      i += 1;
    } else if (ch === 37) {
      const next = skipLineComment(text, i, curLine);
      i = next.pos;
      curLine = next.line;
    } else {
      break;
    }
  }
  return { pos: i, line: curLine };
}

function readControlWord(text, backslashPos) {
  const len = text.length;
  let j = backslashPos + 1;
  while (j < len && isAsciiLetter(text.charCodeAt(j))) {
    j += 1;
  }
  return { name: text.slice(backslashPos + 1, j), end: j };
}

function matchInlineVerb(text, pos) {
  const len = text.length;
  if (pos >= len || text.charCodeAt(pos) !== 92) return -1;
  const { name, end } = readControlWord(text, pos);
  if (name !== "verb") return -1;

  let delimPos = end;
  let starred = false;
  if (delimPos < len && text.charCodeAt(delimPos) === 42) {
    starred = true;
    delimPos += 1;
  }
  if (delimPos >= len) return -1;

  const delim = text.charCodeAt(delimPos);
  if (delim === 10 || delim === 13) return -1;
  if (!starred && isAsciiLetter(delim)) return -1;

  let i = delimPos + 1;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === delim) return i + 1;
    if (ch === 10 || ch === 13) return i;
    i += 1;
  }
  return len;
}

function readBalancedBraces(text, openBracePos, line) {
  const len = text.length;
  const innerStart = openBracePos + 1;
  let i = innerStart;
  let curLine = line;
  let depth = 1;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 37) {
      const next = skipLineComment(text, i, curLine);
      i = next.pos;
      curLine = next.line;
      continue;
    }
    if (ch === 92) {
      if (i + 1 >= len) {
        i += 1;
        break;
      }
      const nextCode = text.charCodeAt(i + 1);
      if (!isAsciiLetter(nextCode)) {
        if (nextCode === 10) curLine += 1;
        i += 2;
        continue;
      }
      const { name, end } = readControlWord(text, i);
      if (name === "verb") {
        const verbEnd = matchInlineVerb(text, i);
        if (verbEnd >= 0) {
          i = verbEnd;
          continue;
        }
      }
      if (name === "begin") {
        const env = tryReadEnvArg(text, end, curLine);
        if (env && VERBATIM_ENVS.has(env.envName)) {
          const afterVerb = findVerbatimEnd(text, env.endPos, env.endLine, env.envName);
          i = afterVerb.pos;
          curLine = afterVerb.line;
          continue;
        }
      }
      i = end;
      continue;
    }
    if (ch === 123) {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === 125) {
      depth -= 1;
      if (depth === 0) {
        return {
          closed: true,
          innerStart,
          innerEnd: i,
          endOffset: i + 1,
          endLine: curLine,
        };
      }
      i += 1;
      continue;
    }
    if (ch === 10) curLine += 1;
    i += 1;
  }

  return {
    closed: false,
    innerStart,
    innerEnd: len,
    endOffset: len,
    endLine: curLine,
  };
}

function tryReadEnvArg(text, pos, line) {
  const skipped = skipWhitespaceAndComments(text, pos, line);
  if (skipped.pos >= text.length || text.charCodeAt(skipped.pos) !== 123) {
    return null;
  }
  const arg = readSimpleBracedText(text, skipped.pos, skipped.line);
  if (!arg) return null;
  return {
    envName: arg.text.trim(),
    endPos: arg.endOffset,
    endLine: arg.endLine,
  };
}

function readSimpleBracedText(text, openBracePos, line) {
  const len = text.length;
  let i = openBracePos + 1;
  let curLine = line;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 125) {
      return {
        text: text.slice(openBracePos + 1, i),
        endOffset: i + 1,
        endLine: curLine,
      };
    }
    if (ch === 10) curLine += 1;
    i += 1;
  }
  return null;
}

function skipOptionalBracketArg(text, pos, line) {
  const skipped = skipWhitespaceAndComments(text, pos, line);
  if (skipped.pos >= text.length || text.charCodeAt(skipped.pos) !== 91) {
    return skipped;
  }
  let i = skipped.pos + 1;
  let curLine = skipped.line;
  let depth = 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 37) {
      const next = skipLineComment(text, i, curLine);
      i = next.pos;
      curLine = next.line;
      continue;
    }
    if (ch === 92) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) curLine += 1;
      i += 2;
      continue;
    }
    if (ch === 91) {
      depth += 1;
    } else if (ch === 93) {
      depth -= 1;
      if (depth === 0) {
        return { pos: i + 1, line: curLine };
      }
    } else if (ch === 10) {
      curLine += 1;
    }
    i += 1;
  }
  return { pos: i, line: curLine };
}

function findVerbatimEnd(text, pos, line, envName) {
  const len = text.length;
  let i = pos;
  let curLine = line;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 92) {
      const { name, end } = readControlWord(text, i);
      if (name === "end") {
        const arg = tryReadEnvArg(text, end, curLine);
        if (arg && arg.envName === envName) {
          return { pos: arg.endPos, line: arg.endLine };
        }
      }
      i = end > i + 1 ? end : i + 1;
      continue;
    }
    if (ch === 10) curLine += 1;
    i += 1;
  }
  return { pos: len, line: curLine };
}

function stripLatexComments(text) {
  const len = text.length;
  const parts = [];
  let sliceStart = 0;
  let i = 0;
  let line = 1;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 37) {
      parts.push(text.slice(sliceStart, i));
      const next = skipLineComment(text, i, line);
      if (next.pos > i && text.charCodeAt(next.pos - 1) === 10) {
        parts.push("\n");
      }
      i = next.pos;
      line = next.line;
      sliceStart = i;
      continue;
    }
    if (ch === 92) {
      if (i + 1 >= len) break;
      const nextCode = text.charCodeAt(i + 1);
      if (!isAsciiLetter(nextCode)) {
        if (nextCode === 10) line += 1;
        i += 2;
        continue;
      }
      const { name, end } = readControlWord(text, i);
      if (name === "verb") {
        const verbEnd = matchInlineVerb(text, i);
        if (verbEnd >= 0) {
          parts.push(text.slice(sliceStart, i));
          i = verbEnd;
          sliceStart = i;
          continue;
        }
      }
      if (name === "begin") {
        const env = tryReadEnvArg(text, end, line);
        if (env && VERBATIM_ENVS.has(env.envName)) {
          parts.push(text.slice(sliceStart, i));
          const afterVerb = findVerbatimEnd(text, env.endPos, env.endLine, env.envName);
          const newlines = afterVerb.line - line;
          if (newlines > 0) parts.push("\n".repeat(newlines));
          i = afterVerb.pos;
          line = afterVerb.line;
          sliceStart = i;
          continue;
        }
      }
      i = end;
      continue;
    }
    if (ch === 10) line += 1;
    i += 1;
  }

  parts.push(text.slice(sliceStart));
  return parts.join("");
}

function findFirstUncommentedBeginDocument(texContent) {
  const len = texContent.length;
  let i = 0;
  let line = 1;

  while (i < len) {
    const ch = texContent.charCodeAt(i);
    if (ch === 37) {
      const next = skipLineComment(texContent, i, line);
      i = next.pos;
      line = next.line;
      continue;
    }
    if (ch === 92) {
      if (i + 1 >= len) break;
      const nextCode = texContent.charCodeAt(i + 1);
      if (!isAsciiLetter(nextCode)) {
        if (nextCode === 10) line += 1;
        i += 2;
        continue;
      }
      const { name, end } = readControlWord(texContent, i);
      if (name === "verb") {
        const verbEnd = matchInlineVerb(texContent, i);
        if (verbEnd >= 0) {
          i = verbEnd;
          continue;
        }
      }
      if (name === "begin") {
        const env = tryReadEnvArg(texContent, end, line);
        if (env && env.envName === "document") {
          return i;
        }
        if (env && VERBATIM_ENVS.has(env.envName)) {
          const afterVerb = findVerbatimEnd(texContent, env.endPos, env.endLine, env.envName);
          i = afterVerb.pos;
          line = afterVerb.line;
          continue;
        }
      }
      i = end;
      continue;
    }
    if (ch === 10) line += 1;
    i += 1;
  }

  return -1;
}

function scanAiEdits(texContent) {
  const edits = [];
  const len = texContent.length;
  let i = 0;
  let line = 1;

  while (i < len) {
    const ch = texContent.charCodeAt(i);
    if (ch === 37) {
      const next = skipLineComment(texContent, i, line);
      i = next.pos;
      line = next.line;
      continue;
    }
    if (ch === 92) {
      if (i + 1 >= len) break;
      const nextCode = texContent.charCodeAt(i + 1);
      if (!isAsciiLetter(nextCode)) {
        if (nextCode === 10) line += 1;
        i += 2;
        continue;
      }
      const { name, end } = readControlWord(texContent, i);
      if (name === "verb") {
        const verbEnd = matchInlineVerb(texContent, i);
        if (verbEnd >= 0) {
          i = verbEnd;
          continue;
        }
      }
      if (name === "begin") {
        const env = tryReadEnvArg(texContent, end, line);
        if (env && VERBATIM_ENVS.has(env.envName)) {
          const afterVerb = findVerbatimEnd(texContent, env.endPos, env.endLine, env.envName);
          i = afterVerb.pos;
          line = afterVerb.line;
          continue;
        }
      }
      if (name === "aiedit") {
        const afterName = skipWhitespaceAndComments(texContent, end, line);
        if (afterName.pos < len && texContent.charCodeAt(afterName.pos) === 123) {
          const parsed = readBalancedBraces(texContent, afterName.pos, afterName.line);
          edits.push({
            index: edits.length,
            startLine: line,
            innerStartLine: afterName.line,
            endLine: parsed.endLine,
            startOffset: i,
            endOffset: parsed.endOffset,
            innerStart: parsed.innerStart,
            innerEnd: parsed.innerEnd,
            innerText: texContent.slice(parsed.innerStart, parsed.innerEnd),
            closed: parsed.closed,
          });
          i = parsed.endOffset;
          line = parsed.endLine;
          continue;
        }
      }
      i = end;
      continue;
    }
    if (ch === 10) line += 1;
    i += 1;
  }

  return edits;
}

function findStructuralViolations(text, startLine, checkBraces = false) {
  const errors = [];
  const len = text.length;
  let i = 0;
  let line = startLine;
  let braceDepth = 0;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 37) {
      const next = skipLineComment(text, i, line);
      i = next.pos;
      line = next.line;
      continue;
    }
    if (ch === 92) {
      if (i + 1 >= len) break;
      const nextCode = text.charCodeAt(i + 1);
      if (!isAsciiLetter(nextCode)) {
        if (nextCode === 92) {
          errors.push(`Line ${line}: Forbidden row/line break "\\\\" inside \\aiedit{...}.`);
        } else if (nextCode === 10) {
          line += 1;
        }
        i += 2;
        continue;
      }
      const { name, end } = readControlWord(text, i);
      if (name === "verb") {
        const verbEnd = matchInlineVerb(text, i);
        if (verbEnd >= 0) {
          i = verbEnd;
          continue;
        }
      }
      if (name === "begin") {
        const env = tryReadEnvArg(text, end, line);
        const label = env ? `\\begin{${env.envName}}` : "\\begin";
        errors.push(`Line ${line}: Forbidden environment ${label} inside \\aiedit{...}.`);
        if (env && VERBATIM_ENVS.has(env.envName)) {
          const afterVerb = findVerbatimEnd(text, env.endPos, env.endLine, env.envName);
          i = afterVerb.pos;
          line = afterVerb.line;
          continue;
        }
      } else if (name === "end") {
        const env = tryReadEnvArg(text, end, line);
        const label = env ? `\\end{${env.envName}}` : "\\end";
        errors.push(`Line ${line}: Forbidden environment boundary ${label} inside \\aiedit{...}.`);
      } else if (FORBIDDEN_AI_EDIT_COMMANDS.has(name)) {
        errors.push(`Line ${line}: Forbidden structural command \\${name} inside \\aiedit{...}.`);
      }
      i = end;
      continue;
    }
    if (ch === 38) {
      errors.push(`Line ${line}: Forbidden table/alignment separator "&" inside \\aiedit{...}.`);
      i += 1;
      continue;
    }
    if (checkBraces) {
      if (ch === 123) {
        braceDepth += 1;
      } else if (ch === 125) {
        braceDepth -= 1;
        if (braceDepth < 0) {
          errors.push(`Line ${line}: Unbalanced closing brace "}" in text.`);
          braceDepth = 0;
        }
      }
    }
    if (ch === 10) line += 1;
    i += 1;
  }

  if (checkBraces && braceDepth !== 0) {
    errors.push(`Line ${startLine}: Unbalanced opening brace "{" in text.`);
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Safe repository path helpers
// ---------------------------------------------------------------------------

function toPosixRelative(repoDir, absPath) {
  return path.relative(repoDir, absPath).split(path.sep).join("/");
}

function resolveSafeInside(repoDir, candidatePath) {
  if (!repoDir || typeof candidatePath !== "string" || !candidatePath.trim()) {
    return null;
  }
  const normalizedInput = candidatePath.trim().replace(/\\/g, "/");
  if (path.isAbsolute(normalizedInput) || path.posix.isAbsolute(normalizedInput)) {
    return null;
  }

  let rootReal;
  try {
    rootReal = fs.realpathSync(repoDir);
  } catch {
    return null;
  }

  const rootResolved = path.resolve(repoDir);
  const resolved = path.resolve(rootResolved, normalizedInput);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    return null;
  }

  if (fs.existsSync(resolved)) {
    try {
      const real = fs.realpathSync(resolved);
      if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
        return null;
      }
    } catch {
      return null;
    }
  }

  return resolved;
}

function collectTexFiles(repoDir) {
  const results = [];
  if (!repoDir || !fs.existsSync(repoDir)) return results;

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name));
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".tex")) {
        results.push(toPosixRelative(repoDir, path.join(dir, entry.name)));
      }
    }
  }

  walk(repoDir);
  results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return results;
}

function normalizeGraphicsPathEntry(entry) {
  const trimmed = entry.trim().replace(/\\/g, "/");
  if (!trimmed || path.posix.isAbsolute(trimmed)) return null;
  const parts = trimmed.split("/").filter((seg) => seg && seg !== ".");
  if (parts.some((seg) => seg === "..")) return null;
  if (parts.length === 0) return null;
  return parts.join("/");
}

function extractGraphicsDir(mainTexContent) {
  if (typeof mainTexContent !== "string" || !mainTexContent) return null;
  const stripped = stripLatexComments(mainTexContent);
  const len = stripped.length;
  let i = 0;

  while (i < len) {
    if (stripped.charCodeAt(i) !== 92) {
      i += 1;
      continue;
    }
    if (i + 1 >= len) break;
    if (!isAsciiLetter(stripped.charCodeAt(i + 1))) {
      i += 2;
      continue;
    }
    const { name, end } = readControlWord(stripped, i);
    if (name === "graphicspath") {
      const afterName = skipWhitespaceAndComments(stripped, end, 1);
      if (afterName.pos < len && stripped.charCodeAt(afterName.pos) === 123) {
        const outer = readBalancedBraces(stripped, afterName.pos, afterName.line);
        if (outer.closed) {
          const inner = stripped.slice(outer.innerStart, outer.innerEnd);
          let j = 0;
          while (j < inner.length) {
            if (inner.charCodeAt(j) === 123) {
              const item = readBalancedBraces(inner, j, 1);
              if (!item.closed) break;
              const normalized = normalizeGraphicsPathEntry(
                inner.slice(item.innerStart, item.innerEnd),
              );
              if (normalized) return normalized;
              j = item.endOffset;
            } else {
              j += 1;
            }
          }
        }
        i = outer.endOffset;
        continue;
      }
    }
    i = end;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Document structure parsing
// ---------------------------------------------------------------------------

/**
 * Detect the main LaTeX file in a repository directory.
 *
 * @param {string} repoDir
 * @param {string} [preferredMainFile]
 * @returns {string | null}
 */
export function detectMainTexFile(repoDir, preferredMainFile) {
  if (!repoDir || !fs.existsSync(repoDir)) return null;

  if (typeof preferredMainFile === "string" && preferredMainFile.trim()) {
    const abs = resolveSafeInside(repoDir, preferredMainFile);
    if (abs) {
      try {
        if (fs.statSync(abs).isFile()) {
          return toPosixRelative(repoDir, abs);
        }
      } catch {
        // Fall through to auto-detection.
      }
    }
  }

  const texFiles = collectTexFiles(repoDir);
  if (texFiles.length === 0) return null;

  const candidates = [];
  for (const relPath of texFiles) {
    const abs = resolveSafeInside(repoDir, relPath);
    if (!abs) continue;
    let raw;
    try {
      raw = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const stripped = stripLatexComments(raw);
    const hasDocClass = /\\documentclass(?![A-Za-z])/.test(stripped);
    const hasBeginDoc = /\\begin\s*\{document\}/.test(stripped);
    const hasEndDoc = /\\end\s*\{document\}/.test(stripped);
    if (!hasDocClass) continue;

    const basename = path.posix.basename(relPath).toLowerCase();
    const depth = relPath.split("/").length - 1;
    candidates.push({
      relPath,
      hasBeginDoc,
      hasEndDoc,
      depth,
      nameRank: MAIN_FILE_PRIORITY.get(basename) ?? 2,
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.hasBeginDoc !== b.hasBeginDoc) return a.hasBeginDoc ? -1 : 1;
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.nameRank !== b.nameRank) return a.nameRank - b.nameRank;
    if (a.hasEndDoc !== b.hasEndDoc) return a.hasEndDoc ? -1 : 1;
    return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
  });

  return candidates[0].relPath;
}

/**
 * Detect the project's figures directory from \graphicspath or existing folders.
 *
 * @param {string} repoDir
 * @param {string} [mainTexContent]
 * @returns {string}
 */
export function detectFiguresDir(repoDir, mainTexContent) {
  let content = mainTexContent;
  if (content === undefined && repoDir) {
    const mainFile = detectMainTexFile(repoDir);
    if (mainFile) {
      const abs = resolveSafeInside(repoDir, mainFile);
      if (abs) {
        try {
          content = fs.readFileSync(abs, "utf8");
        } catch {
          content = undefined;
        }
      }
    }
  }

  const fromGraphicsPath = extractGraphicsDir(content);
  if (fromGraphicsPath) return fromGraphicsPath;

  if (repoDir && fs.existsSync(repoDir)) {
    for (const candidate of FALLBACK_FIGURES_DIRS) {
      const abs = resolveSafeInside(repoDir, candidate);
      if (!abs) continue;
      try {
        if (fs.statSync(abs).isDirectory()) {
          return candidate;
        }
      } catch {
        // Continue checking fallback candidates.
      }
    }
  }

  return "figures";
}

function resolveIncludeTarget(repoDir, mainDir, currentDir, cmdName, rawTarget) {
  const cleaned = rawTarget.trim().replace(/\\/g, "/");
  if (!cleaned) return null;

  const baseDirs =
    cmdName === "subfile" ? [currentDir, mainDir, "."] : [mainDir, currentDir, "."];
  const seenBases = new Set();
  const hasTexExt = path.posix.extname(cleaned).toLowerCase() === ".tex";
  const suffixes = hasTexExt ? [""] : ["", ".tex"];

  for (const baseDir of baseDirs) {
    if (seenBases.has(baseDir)) continue;
    seenBases.add(baseDir);

    for (const suffix of suffixes) {
      const joined = baseDir === "." ? `${cleaned}${suffix}` : path.posix.join(baseDir, `${cleaned}${suffix}`);
      const abs = resolveSafeInside(repoDir, joined);
      if (!abs) continue;
      try {
        if (fs.statSync(abs).isFile()) {
          return { relPath: toPosixRelative(repoDir, abs), absPath: abs, exists: true };
        }
      } catch {
        // Try next suffix/base.
      }
    }
  }

  const fallbackJoined = mainDir === "." ? cleaned : path.posix.join(mainDir, cleaned);
  const fallbackAbs = resolveSafeInside(repoDir, fallbackJoined);
  if (!fallbackAbs) return null;
  return { relPath: toPosixRelative(repoDir, fallbackAbs), absPath: fallbackAbs, exists: false };
}

function resolveBibEntry(repoDir, mainDir, rawEntry) {
  const cleaned = rawEntry.trim().replace(/\\/g, "/");
  if (!cleaned) return null;
  const withExt = cleaned.toLowerCase().endsWith(".bib") ? cleaned : `${cleaned}.bib`;
  const joined = mainDir === "." ? withExt : path.posix.join(mainDir, withExt);
  const abs = resolveSafeInside(repoDir, joined);
  if (!abs) return null;
  return toPosixRelative(repoDir, abs);
}

/**
 * Parse LaTeX document structure across the main file and included files.
 *
 * @param {string} repoDir
 * @param {string} [preferredMainFile]
 * @returns {{
 *   mainFile: string | null,
 *   figuresDir: string,
 *   sections: Array<{ file: string, level: string, title: string, line: number }>,
 *   includes: Array<{ from: string, target: string, line: number }>,
 *   bibFiles: string[]
 * }}
 */
export function parseLatexStructure(repoDir, preferredMainFile) {
  const mainFile = detectMainTexFile(repoDir, preferredMainFile);
  if (!mainFile) {
    return {
      mainFile: null,
      figuresDir: detectFiguresDir(repoDir, ""),
      sections: [],
      includes: [],
      bibFiles: [],
    };
  }

  const mainAbs = resolveSafeInside(repoDir, mainFile);
  const mainContent = mainAbs ? fs.readFileSync(mainAbs, "utf8") : "";
  const figuresDir = detectFiguresDir(repoDir, mainContent);
  const mainDir = path.posix.dirname(mainFile);

  const sections = [];
  const includes = [];
  const bibFiles = [];
  const seenBibs = new Set();
  const visited = new Set();

  function parseFile(relPath, content) {
    if (visited.has(relPath)) return;
    visited.add(relPath);

    const currentDir = path.posix.dirname(relPath);
    const len = content.length;
    let i = 0;
    let line = 1;

    while (i < len) {
      const ch = content.charCodeAt(i);
      if (ch === 37) {
        const next = skipLineComment(content, i, line);
        i = next.pos;
        line = next.line;
        continue;
      }
      if (ch === 92) {
        if (i + 1 >= len) break;
        const nextCode = content.charCodeAt(i + 1);
        if (!isAsciiLetter(nextCode)) {
          if (nextCode === 10) line += 1;
          i += 2;
          continue;
        }
        const { name, end } = readControlWord(content, i);
        if (name === "verb") {
          const verbEnd = matchInlineVerb(content, i);
          if (verbEnd >= 0) {
            i = verbEnd;
            continue;
          }
        }
        if (name === "begin") {
          const env = tryReadEnvArg(content, end, line);
          if (env && VERBATIM_ENVS.has(env.envName)) {
            const afterVerb = findVerbatimEnd(content, env.endPos, env.endLine, env.envName);
            i = afterVerb.pos;
            line = afterVerb.line;
            continue;
          }
          i = end;
          continue;
        }
        if (SECTION_COMMANDS.has(name)) {
          let cursor = skipWhitespaceAndComments(content, end, line);
          if (cursor.pos < len && content.charCodeAt(cursor.pos) === 42) {
            cursor = skipWhitespaceAndComments(content, cursor.pos + 1, cursor.line);
          }
          cursor = skipOptionalBracketArg(content, cursor.pos, cursor.line);
          cursor = skipWhitespaceAndComments(content, cursor.pos, cursor.line);
          if (cursor.pos < len && content.charCodeAt(cursor.pos) === 123) {
            const arg = readBalancedBraces(content, cursor.pos, cursor.line);
            if (arg.closed) {
              const title = content.slice(arg.innerStart, arg.innerEnd).replace(/\s+/g, " ").trim();
              sections.push({ file: relPath, level: name, title, line });
              i = arg.endOffset;
              line = arg.endLine;
              continue;
            }
          }
          i = end;
          continue;
        }
        if (INCLUDE_COMMANDS.has(name)) {
          const cursor = skipWhitespaceAndComments(content, end, line);
          if (cursor.pos < len && content.charCodeAt(cursor.pos) === 123) {
            const arg = readBalancedBraces(content, cursor.pos, cursor.line);
            if (arg.closed) {
              const rawTarget = content.slice(arg.innerStart, arg.innerEnd);
              const resolved = resolveIncludeTarget(repoDir, mainDir, currentDir, name, rawTarget);
              if (resolved) {
                includes.push({ from: relPath, target: resolved.relPath, line });
                if (resolved.exists && !visited.has(resolved.relPath)) {
                  try {
                    const childContent = fs.readFileSync(resolved.absPath, "utf8");
                    parseFile(resolved.relPath, childContent);
                  } catch {
                    // Ignore unreadable included files.
                  }
                }
              }
              i = arg.endOffset;
              line = arg.endLine;
              continue;
            }
          }
          i = end;
          continue;
        }
        if (name === "bibliography" || name === "addbibresource") {
          let cursor = skipWhitespaceAndComments(content, end, line);
          if (name === "addbibresource") {
            cursor = skipOptionalBracketArg(content, cursor.pos, cursor.line);
            cursor = skipWhitespaceAndComments(content, cursor.pos, cursor.line);
          }
          if (cursor.pos < len && content.charCodeAt(cursor.pos) === 123) {
            const arg = readBalancedBraces(content, cursor.pos, cursor.line);
            if (arg.closed) {
              const rawList = content.slice(arg.innerStart, arg.innerEnd);
              const entries = name === "bibliography" ? rawList.split(",") : [rawList];
              for (const entry of entries) {
                const bibPath = resolveBibEntry(repoDir, mainDir, entry);
                if (bibPath && !seenBibs.has(bibPath)) {
                  seenBibs.add(bibPath);
                  bibFiles.push(bibPath);
                }
              }
              i = arg.endOffset;
              line = arg.endLine;
              continue;
            }
          }
          i = end;
          continue;
        }
        i = end;
        continue;
      }
      if (ch === 10) line += 1;
      i += 1;
    }
  }

  parseFile(mainFile, mainContent);

  return {
    mainFile,
    figuresDir,
    sections,
    includes,
    bibFiles,
  };
}

// ---------------------------------------------------------------------------
// AI Color preamble & macro management
// ---------------------------------------------------------------------------

function hasUncommentedXcolorImport(preambleText) {
  const stripped = stripLatexComments(preambleText);
  const re = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    const packages = match[1].split(",").map((pkg) => pkg.trim());
    if (packages.includes("xcolor")) {
      return true;
    }
  }
  return false;
}

/**
 * Ensure the sentinel-bounded AI color preamble exists and uses the requested color.
 *
 * @param {string} texContent
 * @param {string} [colorInput]
 * @returns {{ content: string, changed: boolean, addedXcolor: boolean, colorHex: string }}
 */
export function ensureAiColorPreamble(texContent, colorInput) {
  const { hex } = resolveAiColorHex(colorInput);
  const eol = texContent.includes("\r\n") ? "\r\n" : "\n";
  const sentinelMatch = SENTINEL_BLOCK_RE.exec(texContent);

  if (sentinelMatch) {
    const [fullMatch, header, body, footer] = sentinelMatch;
    const before = texContent.slice(0, sentinelMatch.index);
    const after = texContent.slice(sentinelMatch.index + fullMatch.length);

    const hasXcolorInside = hasUncommentedXcolorImport(body);
    const beginDocAfter = findFirstUncommentedBeginDocument(after);
    const preambleOutside =
      before + (beginDocAfter >= 0 ? after.slice(0, beginDocAfter) : "");
    const hasXcolorOutside = hasUncommentedXcolorImport(preambleOutside);

    let updatedBody = body;
    let addedXcolor = false;

    if (!hasXcolorInside && !hasXcolorOutside) {
      updatedBody = `\\usepackage{xcolor}${eol}${updatedBody}`;
      addedXcolor = true;
    }

    const defineLine = `\\definecolor{aieditcolor}{HTML}{${hex}}`;
    const defineRe = /\\definecolor\{aieditcolor\}\{HTML\}\{[0-9A-Fa-f]{6}\}/;
    if (defineRe.test(updatedBody)) {
      updatedBody = updatedBody.replace(defineRe, defineLine);
    } else if (/\\providecommand\{\\aiedit\}/.test(updatedBody)) {
      updatedBody = updatedBody.replace(/\\providecommand\{\\aiedit\}/, `${defineLine}${eol}\\providecommand{\\aiedit}`);
    } else {
      const sep = updatedBody && !updatedBody.endsWith("\n") ? eol : "";
      updatedBody = `${updatedBody}${sep}${defineLine}${eol}`;
    }

    if (!/\\providecommand\{\\aiedit\}\[1\]\{/.test(updatedBody)) {
      const sep = updatedBody && !updatedBody.endsWith("\n") ? eol : "";
      updatedBody = `${updatedBody}${sep}${MACRO_VISIBLE_STR}${eol}`;
    }

    const content = `${before}${header}${updatedBody}${footer}${after}`;
    return {
      content,
      changed: content !== texContent,
      addedXcolor,
      colorHex: hex,
    };
  }

  const beginDocOffset = findFirstUncommentedBeginDocument(texContent);
  if (beginDocOffset < 0) {
    throw new Error("Cannot insert AI color preamble: missing \\begin{document}.");
  }

  const before = texContent.slice(0, beginDocOffset);
  const after = texContent.slice(beginDocOffset);
  const hasXcolor = hasUncommentedXcolorImport(before);
  const addedXcolor = !hasXcolor;

  const blockLines = [SENTINEL_START];
  if (addedXcolor) {
    blockLines.push("\\usepackage{xcolor}");
  }
  blockLines.push(`\\definecolor{aieditcolor}{HTML}{${hex}}`);
  blockLines.push(MACRO_VISIBLE_STR);
  blockLines.push(SENTINEL_END);
  const block = blockLines.join(eol);

  let prefix = "";
  if (before.length > 0) {
    if (/(?:\r?\n){2}$/.test(before)) {
      prefix = "";
    } else if (/\r?\n$/.test(before)) {
      prefix = eol;
    } else {
      prefix = eol + eol;
    }
  }
  const suffix = eol + eol;

  return {
    content: `${before}${prefix}${block}${suffix}${after}`,
    changed: true,
    addedXcolor,
    colorHex: hex,
  };
}

/**
 * Find all \aiedit{...} spans using the balanced-brace LaTeX scanner.
 *
 * @param {string} texContent
 * @param {string} [relPath]
 * @returns {Array<{
 *   file: string,
 *   index: number,
 *   startLine: number,
 *   endLine: number,
 *   startOffset: number,
 *   endOffset: number,
 *   innerText: string,
 *   preview: string
 * }>}
 */
export function findAiEdits(texContent, relPath = "") {
  const edits = scanAiEdits(texContent);
  return edits.map((edit) => {
    const collapsed = edit.innerText.replace(/\s+/g, " ").trim();
    const preview =
      collapsed.length > PREVIEW_MAX_LENGTH
        ? `${collapsed.slice(0, PREVIEW_MAX_LENGTH - 3)}...`
        : collapsed;
    return {
      file: relPath,
      index: edit.index,
      startLine: edit.startLine,
      endLine: edit.endLine,
      startOffset: edit.startOffset,
      endOffset: edit.endOffset,
      innerText: edit.innerText,
      preview,
    };
  });
}

/**
 * Validate \aiedit{...} spans for balanced braces and forbidden structural wraps.
 *
 * @param {string} texContent
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function lintAiEditContent(texContent) {
  const edits = scanAiEdits(texContent);
  const errors = [];

  for (const edit of edits) {
    if (!edit.closed) {
      errors.push(`Line ${edit.startLine}: Unbalanced braces in \\aiedit{...} (missing closing "}").`);
    }
    const innerErrors = findStructuralViolations(edit.innerText, edit.innerStartLine, false);
    errors.push(...innerErrors);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Check whether a text snippet is plain prose safe to wrap in \aiedit{...}.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isPlainProse(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return findStructuralViolations(text, 1, true).length === 0;
}

/**
 * Wrap plain prose in \aiedit{...}, preserving surrounding whitespace.
 * Returns non-prose or already single-wrapped text unchanged.
 *
 * @param {string} text
 * @returns {string}
 */
export function wrapPlainProse(text) {
  if (typeof text !== "string") return text;
  const match = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!match) return text;
  const [, leading, inner, trailing] = match;
  if (!inner) return text;

  const existing = scanAiEdits(inner);
  if (
    existing.length === 1 &&
    existing[0].closed &&
    existing[0].startOffset === 0 &&
    existing[0].endOffset === inner.length
  ) {
    return text;
  }

  if (!isPlainProse(inner)) return text;

  const lastNewlineIdx = inner.lastIndexOf("\n");
  const lastLine = lastNewlineIdx >= 0 ? inner.slice(lastNewlineIdx + 1) : inner;
  if (findUnescapedCommentStart(lastLine) >= 0) {
    const trailingEolMatch = trailing.match(/^([ \t]*\r?\n)([\s\S]*)$/);
    if (trailingEolMatch) {
      const [, eol, restTrailing] = trailingEolMatch;
      return `${leading}\\aiedit{${inner}${eol}}${restTrailing}`;
    }
    const eol = inner.includes("\r\n") ? "\r\n" : "\n";
    return `${leading}\\aiedit{${inner}${eol}}${trailing}`;
  }

  return `${leading}\\aiedit{${inner}}${trailing}`;
}

/**
 * Unwrap all or selected \aiedit{...} spans while preserving exact inner text.
 *
 * @param {string} texContent
 * @param {number[]} [indices]
 * @returns {{ content: string, acceptedCount: number, remainingCount: number }}
 */
export function acceptAiEdits(texContent, indices) {
  const edits = scanAiEdits(texContent);
  const targetSet = Array.isArray(indices) ? new Set(indices) : null;
  const toAccept = targetSet ? edits.filter((edit) => targetSet.has(edit.index)) : edits;

  for (const edit of toAccept) {
    if (!edit.closed) {
      throw new Error(
        `Cannot accept unbalanced \\aiedit{...} at line ${edit.startLine} (missing closing "}").`,
      );
    }
  }

  const ordered = [...toAccept].sort((a, b) => b.startOffset - a.startOffset);
  let content = texContent;
  for (const edit of ordered) {
    content =
      content.slice(0, edit.startOffset) + edit.innerText + content.slice(edit.endOffset);
  }

  return {
    content,
    acceptedCount: toAccept.length,
    remainingCount: edits.length - toAccept.length,
  };
}

/**
 * Toggle \aiedit color rendering between colored and invisible (pass-through).
 *
 * @param {string} texContent
 * @param {boolean} visible
 * @returns {{ content: string, changed: boolean, visible: boolean }}
 */
export function toggleAiColorVisibility(texContent, visible) {
  const isVisible = Boolean(visible);
  const searchRe = isVisible ? MACRO_HIDDEN_RE : MACRO_VISIBLE_RE;
  const replacement = isVisible ? MACRO_VISIBLE_STR : MACRO_HIDDEN_STR;

  const sentinelMatch = SENTINEL_BLOCK_RE.exec(texContent);
  if (sentinelMatch) {
    const [fullMatch, header, body, footer] = sentinelMatch;
    if (!searchRe.test(body)) {
      return { content: texContent, changed: false, visible: isVisible };
    }
    const updatedBody = body.replace(searchRe, replacement);
    const content =
      texContent.slice(0, sentinelMatch.index) +
      header +
      updatedBody +
      footer +
      texContent.slice(sentinelMatch.index + fullMatch.length);
    return { content, changed: content !== texContent, visible: isVisible };
  }

  const beginDocOffset = findFirstUncommentedBeginDocument(texContent);
  const scopeEnd = beginDocOffset >= 0 ? beginDocOffset : texContent.length;
  const preamble = texContent.slice(0, scopeEnd);
  const lines = preamble.split(/(\r?\n)/);
  let changed = false;

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    if (/^\s*%/.test(line)) continue;
    const commentIdx = findUnescapedCommentStart(line);
    const codePart = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
    const commentPart = commentIdx >= 0 ? line.slice(commentIdx) : "";
    if (searchRe.test(codePart)) {
      lines[i] = codePart.replace(searchRe, replacement) + commentPart;
      changed = true;
      break;
    }
  }

  if (!changed) {
    return { content: texContent, changed: false, visible: isVisible };
  }

  return {
    content: lines.join("") + texContent.slice(scopeEnd),
    changed: true,
    visible: isVisible,
  };
}

function findUnescapedCommentStart(lineText) {
  let i = 0;
  while (i < lineText.length) {
    const ch = lineText.charCodeAt(i);
    if (ch === 92) {
      if (i + 1 < lineText.length && isAsciiLetter(lineText.charCodeAt(i + 1))) {
        const { name, end } = readControlWord(lineText, i);
        if (name === "verb") {
          const verbEnd = matchInlineVerb(lineText, i);
          if (verbEnd >= 0) {
            i = verbEnd;
            continue;
          }
        }
        i = end;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === 37) {
      return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Remove the sentinel-bounded AI color preamble block when zero edits remain project-wide.
 * Leaves any user-authored packages outside the sentinel block untouched.
 *
 * @param {string} texContent
 * @param {number} totalRemainingAcrossProject
 * @returns {{ content: string, removed: boolean }}
 */
export function removeAiColorPreambleIfUnused(texContent, totalRemainingAcrossProject) {
  if (totalRemainingAcrossProject !== 0) {
    return { content: texContent, removed: false };
  }

  const sentinelMatch = SENTINEL_BLOCK_RE.exec(texContent);
  if (!sentinelMatch) {
    return { content: texContent, removed: false };
  }

  const eol = texContent.includes("\r\n") ? "\r\n" : "\n";
  let before = texContent.slice(0, sentinelMatch.index);
  let after = texContent.slice(sentinelMatch.index + sentinelMatch[0].length);

  if (!before) {
    after = after.replace(/^(?:\r?\n)+/, "");
  } else {
    before = before.replace(/(?:\r?\n){2,}$/, eol);
  }

  return {
    content: `${before}${after}`,
    removed: true,
  };
}
