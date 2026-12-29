#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import {
  resolveDataDir,
  normalizeOverleafUrl,
  validateAlias,
  resolveSafeRepoPath,
  loadRegistry,
  saveRegistry,
  getProject,
  getRepoDir,
} from "./registry.mjs";

import {
  resolveAuthForProject,
  redactSecrets,
  cloneProject,
  pullProject,
  getStatusAndDiff,
  stageAsset,
  discardChanges,
  commitAndPush,
} from "./git-client.mjs";

import {
  resolveAiColorHex,
  detectMainTexFile,
  detectFiguresDir,
  parseLatexStructure,
  ensureAiColorPreamble,
  findAiEdits,
  lintAiEditContent,
  wrapPlainProse,
  acceptAiEdits,
  toggleAiColorVisibility,
  removeAiColorPreambleIfUnused,
} from "./latex-utils.mjs";

const SERVER_INFO = Object.freeze({
  name: "overleaf-git",
  version: "0.2.0",
});

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const SKIP_DIRS = new Set([".git", "node_modules"]);
const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

const TOOLS = [
  {
    name: "overleaf_list_projects",
    description:
      "List all registered Overleaf projects, their persistent read-only/read-write mode, auth mode, and local clone status.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_add_project",
    description:
      "Register and clone an Overleaf project (by project URL, 24-hex ID, or custom Git URL). Always starts in read-only mode.",
    inputSchema: {
      type: "object",
      properties: {
        alias: {
          type: "string",
          description: "Short local alias matching ^[a-z0-9][a-z0-9._-]{0,63}$.",
        },
        urlOrId: {
          type: "string",
          description: "Overleaf project URL, 24-hex project ID, or custom self-hosted Git URL.",
        },
        mainFile: {
          type: "string",
          description: "Optional path to the main .tex file relative to the repo root.",
        },
        authMode: {
          type: "string",
          enum: ["overleaf-token", "credential-helper"],
          description:
            'Authentication mode. Defaults to "overleaf-token" for https://git.overleaf.com and "credential-helper" otherwise.',
        },
        tokenEnvVar: {
          type: "string",
          description: 'Optional env var name holding the Overleaf Git token (default "OVERLEAF_GIT_TOKEN").',
        },
        aiColor: {
          type: "string",
          description: "Optional default AI edit highlight color preset (blue, teal, purple, red, orange, green) or #RRGGBB hex.",
        },
      },
      required: ["alias", "urlOrId"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "overleaf_remove_project",
    description:
      "Unregister an Overleaf project from the local registry and optionally delete its local Git clone.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        deleteLocalClone: {
          type: "boolean",
          description: "Whether to delete the local cloned repository directory (default false).",
        },
      },
      required: ["alias"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_set_mode",
    description:
      'Set and persist a project\'s access mode ("read-only" or "read-write") in projects.json. Only unlock read-write after explicit user permission.',
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        mode: {
          type: "string",
          enum: ["read-only", "read-write"],
          description: "Persistent project access mode.",
        },
      },
      required: ["alias", "mode"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_pull",
    description:
      'Fetch and pull remote updates from Overleaf. Defaults to strategy "abort" on dirty trees; use "stash_and_pull" to safely reconcile local and remote edits.',
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        strategy: {
          type: "string",
          enum: ["abort", "stash_and_pull"],
          description: 'How to handle local uncommitted changes ("abort" or "stash_and_pull").',
        },
      },
      required: ["alias"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "overleaf_list_files",
    description:
      "List files in a registered Overleaf project repository (excluding .git and node_modules).",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        path: {
          type: "string",
          description: "Optional subdirectory relative to the repository root.",
        },
      },
      required: ["alias"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_read_file",
    description: "Read a text file inside a registered Overleaf project, optionally sliced by line range.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        path: { type: "string", description: "File path relative to the repository root." },
        startLine: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-indexed inclusive starting line number.",
        },
        endLine: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-indexed inclusive ending line number.",
        },
      },
      required: ["alias", "path"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_get_structure",
    description:
      "Parse the LaTeX document structure: main .tex file, figures directory, sections, includes, and .bib files.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        mainFile: {
          type: "string",
          description: "Optional override for the main .tex file path.",
        },
      },
      required: ["alias"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_diff",
    description:
      "Show working-tree status, unified text diff, binary asset sizes, and untracked files (including staged plots).",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        path: {
          type: "string",
          description: "Optional file or directory path relative to the repository root.",
        },
      },
      required: ["alias"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_edit_file",
    description:
      "Apply a targeted local text replacement inside a read-write Overleaf project. When colorEdits is true, lints \\aiedit{...} spans before writing and updates the main .tex preamble automatically.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        path: { type: "string", description: "Target file path relative to the repository root." },
        oldText: { type: "string", description: "Exact existing text to replace." },
        newText: { type: "string", description: "Replacement text." },
        replaceAll: {
          type: "boolean",
          description: "Replace all occurrences instead of requiring a unique match (default false).",
        },
        colorEdits: {
          type: "boolean",
          description: "Enable AI Color Mode validation and auto-preamble setup in the main .tex file.",
        },
        color: {
          type: "string",
          description: "Optional AI edit highlight color preset or #RRGGBB hex.",
        },
        autoWrapPlainProse: {
          type: "boolean",
          description: "When colorEdits is true, wrap plain prose newText in \\aiedit{...} automatically.",
        },
      },
      required: ["alias", "path", "oldText", "newText"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_write_file",
    description:
      "Create or overwrite a local file inside a read-write Overleaf project. Stages changes locally until overleaf_push is approved.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        path: { type: "string", description: "File path relative to the repository root." },
        content: { type: "string", description: "Full UTF-8 file contents." },
        colorEdits: {
          type: "boolean",
          description: "Optional AI Color Mode validation and auto-preamble setup in the main .tex file.",
        },
        color: {
          type: "string",
          description: "Optional AI edit highlight color preset or #RRGGBB hex.",
        },
        autoWrapPlainProse: {
          type: "boolean",
          description: "When colorEdits is true, wrap plain prose content in \\aiedit{...} automatically.",
        },
      },
      required: ["alias", "path", "content"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_upload_asset",
    description:
      "Stage a local plot/figure asset (.png, .pdf, .svg, .jpg, .jpeg, .eps, .tikz, .csv) into a read-write Overleaf project. Auto-detects the figures directory if destPath is omitted and returns an \\includegraphics snippet.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        sourceLocalPath: { type: "string", description: "Absolute or local filesystem path to the plot/figure file." },
        destPath: {
          type: "string",
          description: "Optional destination path relative to the repo root. Defaults to <figuresDir>/<basename>.",
        },
        width: {
          type: "string",
          description: 'Optional width argument for the returned \\includegraphics snippet (default "\\linewidth").',
        },
        caption: {
          type: "string",
          description: "Optional caption text for generating a suggested figure environment snippet.",
        },
        label: {
          type: "string",
          description: "Optional LaTeX label (e.g. fig:loss) for generating a suggested figure environment snippet.",
        },
      },
      required: ["alias", "sourceLocalPath"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_discard_changes",
    description:
      "Revert local tracked modifications and remove untracked files (including staged plots) in a read-write Overleaf project.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        path: {
          type: "string",
          description: "Optional relative file or directory path to discard. Omit to discard all changes.",
        },
      },
      required: ["alias"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_manage_ai_edits",
    description:
      'List, accept/unwrap, or toggle PDF visibility of \\aiedit{...} spans. "list" works in read-only mode; "accept" and "toggle_visibility" require read-write.',
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        action: {
          type: "string",
          enum: ["list", "accept", "toggle_visibility"],
          description: "Action to perform on AI edits.",
        },
        path: {
          type: "string",
          description: 'Optional .tex file path to scope "list" or "accept". Required when specifying "indices".',
        },
        indices: {
          type: "array",
          items: { type: "integer", minimum: 0 },
          description: 'Optional 0-based edit indices to accept in "path". Omit to accept all edits.',
        },
        visible: {
          type: "boolean",
          description: 'Required for "toggle_visibility": true to show colors, false to render plain text.',
        },
      },
      required: ["alias", "action"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "overleaf_push",
    description:
      "Commit staged changes and push to the remote Overleaf repository. Requires read-write mode, approvedByUser === true, non-empty commitMessage, and zero remote drift. Never force-pushes.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Registered project alias." },
        commitMessage: { type: "string", description: "Non-empty Git commit message." },
        approvedByUser: {
          type: "boolean",
          description: "Must be explicitly true only after the user reviews the diff/summary and approves pushing.",
        },
      },
      required: ["alias", "commitMessage", "approvedByUser"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function assertReadWrite(project) {
  if (!project || project.mode !== "read-write") {
    const alias = project?.alias ?? "(unknown)";
    throw new Error(
      `Project "${alias}" is in read-only mode. Obtain explicit user approval and call overleaf_set_mode("${alias}", "read-write") before modifying files or pushing.`,
    );
  }
}

function toPosixRelative(repoDir, absPath) {
  return path.relative(fs.realpathSync(repoDir), absPath).split(path.sep).join("/");
}

function assertRepoExists(repoDir, alias) {
  if (!fs.existsSync(repoDir)) {
    throw new Error(`Local clone for project "${alias}" does not exist at "${repoDir}".`);
  }
}

function collectFilesRecursive(repoDir, rootAbsDir, { extensionFilter = null } = {}) {
  const realRepoDir = fs.realpathSync(repoDir);
  const results = [];
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(fullPath);
        }
      } else if (entry.isFile()) {
        if (extensionFilter && !entry.name.toLowerCase().endsWith(extensionFilter)) {
          continue;
        }
        results.push(path.relative(realRepoDir, fullPath).split(path.sep).join("/"));
      }
    }
  }
  walk(rootAbsDir);
  results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return results;
}

function pushSecretWithTrimmed(target, value) {
  if (typeof value === "string" && value.trim().length > 0) {
    target.push(value);
    const trimmed = value.trim();
    if (trimmed !== value) {
      target.push(trimmed);
    }
  }
}

function collectKnownSecrets(dataDir, extraSecrets = []) {
  const secrets = [];
  for (const secret of extraSecrets) {
    pushSecretWithTrimmed(secrets, secret);
  }
  pushSecretWithTrimmed(secrets, process.env.OVERLEAF_GIT_TOKEN);

  try {
    const registry = loadRegistry(dataDir);
    for (const project of Object.values(registry.projects)) {
      const envName =
        typeof project?.tokenEnvVar === "string" && project.tokenEnvVar.trim()
          ? project.tokenEnvVar.trim()
          : null;
      if (envName) {
        pushSecretWithTrimmed(secrets, process.env[envName]);
      }
    }
  } catch {
    // Best-effort secret collection only.
  }

  const credsCandidates = [path.join(path.resolve(dataDir), "credentials.json")];
  if (!process.env.OVERLEAF_DATA_DIR?.trim()) {
    const sharedCredsPath = path.join(os.homedir(), ".antigravity-overleaf", "credentials.json");
    if (sharedCredsPath !== credsCandidates[0]) {
      credsCandidates.push(sharedCredsPath);
    }
  }
  for (const credsPath of credsCandidates) {
    try {
      const stat = fs.statSync(credsPath);
      if (process.platform === "win32" || (stat.mode & 0o077) === 0) {
        const parsed = JSON.parse(fs.readFileSync(credsPath, "utf8"));
        if (isPlainObject(parsed)) {
          for (const value of Object.values(parsed)) {
            pushSecretWithTrimmed(secrets, value);
          }
        }
      }
    } catch {
      // Best-effort secret collection only.
    }
  }

  return secrets;
}

function sanitizeProjectEntry(alias, entry, dataDir) {
  const repoDir = getRepoDir(dataDir, alias);
  return {
    alias,
    projectId: entry.projectId ?? null,
    gitUrl: entry.gitUrl,
    mode: entry.mode === "read-write" ? "read-write" : "read-only",
    authMode: entry.authMode ?? "credential-helper",
    tokenEnvVar: entry.tokenEnvVar ?? "OVERLEAF_GIT_TOKEN",
    aiColor: entry.aiColor ?? "blue",
    mainFile: entry.mainFile ?? null,
    addedAt: entry.addedAt ?? null,
    repoExists: fs.existsSync(repoDir),
  };
}

function readTextFileChecked(absPath, label) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    throw new Error(`File not found: "${label}".`);
  }
  if (!stat.isFile()) {
    throw new Error(`Path is not a regular file: "${label}".`);
  }
  const buf = fs.readFileSync(absPath);
  if (buf.includes(0)) {
    throw new Error(`File "${label}" appears to be binary (${buf.length} bytes) and cannot be read as UTF-8 text.`);
  }
  return buf.toString("utf8");
}

function prepareColorEditsWrite({
  repoDir,
  project,
  targetRelPath,
  targetCandidateContent,
  color,
  autoWrapPlainProse,
}) {
  const processedContent = autoWrapPlainProse
    ? wrapPlainProse(targetCandidateContent)
    : targetCandidateContent;

  const lint = lintAiEditContent(processedContent);
  if (!lint.valid) {
    throw new Error(`AI edit lint failed:\n- ${lint.errors.join("\n- ")}`);
  }

  const colorChoice = color ?? project.aiColor ?? "blue";
  const { hex } = resolveAiColorHex(colorChoice);

  const mainFile = detectMainTexFile(repoDir, project.mainFile);
  if (!mainFile) {
    throw new Error(
      "Cannot enable AI color preamble: could not detect a main .tex file containing \\documentclass.",
    );
  }

  if (targetRelPath === mainFile) {
    const preambleRes = ensureAiColorPreamble(processedContent, colorChoice);
    return {
      targetContent: preambleRes.content,
      mainFile,
      mainAbsPath: null,
      mainContentToWrite: null,
      preambleUpdated: preambleRes.changed,
      addedXcolor: preambleRes.addedXcolor,
      colorHex: preambleRes.colorHex ?? hex,
    };
  }

  const mainAbsPath = resolveSafeRepoPath(repoDir, mainFile);
  const existingMainContent = readTextFileChecked(mainAbsPath, mainFile);
  const preambleRes = ensureAiColorPreamble(existingMainContent, colorChoice);

  return {
    targetContent: processedContent,
    mainFile,
    mainAbsPath,
    mainContentToWrite: preambleRes.changed ? preambleRes.content : null,
    preambleUpdated: preambleRes.changed,
    addedXcolor: preambleRes.addedXcolor,
    colorHex: preambleRes.colorHex ?? hex,
  };
}

function safeRemoveCloneDir(dataDir, alias) {
  const reposRoot = path.join(path.resolve(dataDir), "repos");
  const repoDir = getRepoDir(dataDir, alias);
  const resolvedRoot = path.resolve(reposRoot);
  const resolvedRepo = path.resolve(repoDir);
  if (!resolvedRepo.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Refusing to delete path outside repos directory for alias "${alias}".`);
  }
  if (fs.existsSync(resolvedRepo)) {
    fs.rmSync(resolvedRepo, { recursive: true, force: true });
    return true;
  }
  return false;
}

const HANDLERS = {
  async overleaf_list_projects(_args, dataDir) {
    const registry = loadRegistry(dataDir);
    const projects = Object.keys(registry.projects)
      .sort()
      .map((alias) => sanitizeProjectEntry(alias, registry.projects[alias], dataDir));
    return { projects };
  },

  async overleaf_add_project(args, dataDir) {
    const alias = validateAlias(args.alias);
    const normalized = normalizeOverleafUrl(args.urlOrId);
    const registry = loadRegistry(dataDir);

    if (Object.prototype.hasOwnProperty.call(registry.projects, alias)) {
      throw new Error(`Project alias "${alias}" is already registered.`);
    }

    const authMode = args.authMode ?? normalized.defaultAuthMode;
    if (authMode !== "overleaf-token" && authMode !== "credential-helper") {
      throw new Error(`Invalid authMode "${authMode}". Use "overleaf-token" or "credential-helper".`);
    }
    if (authMode === "overleaf-token" && normalized.hostname !== "git.overleaf.com") {
      throw new Error(
        'authMode "overleaf-token" is strictly restricted to https://git.overleaf.com remotes.',
      );
    }

    let tokenEnvVar = "OVERLEAF_GIT_TOKEN";
    if (args.tokenEnvVar !== undefined) {
      if (typeof args.tokenEnvVar !== "string" || !ENV_VAR_NAME_RE.test(args.tokenEnvVar.trim())) {
        throw new Error(`Invalid tokenEnvVar "${String(args.tokenEnvVar)}".`);
      }
      tokenEnvVar = args.tokenEnvVar.trim();
    }

    let aiColor = "blue";
    if (args.aiColor !== undefined) {
      const resolvedColor = resolveAiColorHex(args.aiColor);
      aiColor = resolvedColor.name;
    }

    const repoDir = getRepoDir(dataDir, alias);
    if (fs.existsSync(repoDir)) {
      throw new Error(`Destination directory already exists for alias "${alias}": "${repoDir}".`);
    }

    const candidateEntry = {
      alias,
      projectId: normalized.projectId,
      gitUrl: normalized.gitUrl,
      mode: "read-only",
      authMode,
      tokenEnvVar,
      aiColor,
      mainFile: null,
      addedAt: new Date().toISOString(),
    };

    const auth = resolveAuthForProject(candidateEntry, dataDir);
    try {
      await cloneProject(normalized.gitUrl, repoDir, auth, { tokenEnvVar });

      if (typeof args.mainFile === "string" && args.mainFile.trim()) {
        const absMain = resolveSafeRepoPath(repoDir, args.mainFile.trim());
        if (!fs.existsSync(absMain) || !fs.statSync(absMain).isFile()) {
          throw new Error(`Specified mainFile not found: "${args.mainFile}".`);
        }
        candidateEntry.mainFile = toPosixRelative(repoDir, absMain);
      } else {
        candidateEntry.mainFile = detectMainTexFile(repoDir);
      }

      registry.projects[alias] = candidateEntry;
      saveRegistry(dataDir, registry);
    } catch (err) {
      try {
        safeRemoveCloneDir(dataDir, alias);
      } catch {
        // Ignore rollback cleanup failure.
      }
      throw err;
    }

    return sanitizeProjectEntry(alias, candidateEntry, dataDir);
  },

  async overleaf_remove_project(args, dataDir) {
    const alias = validateAlias(args.alias);
    const registry = loadRegistry(dataDir);
    if (!Object.prototype.hasOwnProperty.call(registry.projects, alias)) {
      throw new Error(`Project "${alias}" is not registered.`);
    }

    delete registry.projects[alias];
    saveRegistry(dataDir, registry);

    let removedLocalClone = false;
    if (args.deleteLocalClone === true) {
      removedLocalClone = safeRemoveCloneDir(dataDir, alias);
    }

    return { alias, removed: true, removedLocalClone };
  },

  async overleaf_set_mode(args, dataDir) {
    const alias = validateAlias(args.alias);
    if (args.mode !== "read-only" && args.mode !== "read-write") {
      throw new Error(`Invalid mode "${String(args.mode)}". Use "read-only" or "read-write".`);
    }

    const registry = loadRegistry(dataDir);
    if (!Object.prototype.hasOwnProperty.call(registry.projects, alias)) {
      throw new Error(`Project "${alias}" is not registered.`);
    }

    registry.projects[alias].mode = args.mode;
    saveRegistry(dataDir, registry);
    return sanitizeProjectEntry(alias, registry.projects[alias], dataDir);
  },

  async overleaf_pull(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);
    const strategy = args.strategy ?? "abort";
    const auth = resolveAuthForProject(project, dataDir);
    const result = await pullProject(repoDir, auth, strategy, {
      tokenEnvVar: project.tokenEnvVar,
    });
    return { alias, ...result };
  },

  async overleaf_list_files(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    let rootAbs = fs.realpathSync(repoDir);
    if (typeof args.path === "string" && args.path.trim()) {
      rootAbs = resolveSafeRepoPath(repoDir, args.path.trim());
      if (!fs.existsSync(rootAbs) || !fs.statSync(rootAbs).isDirectory()) {
        throw new Error(`Directory not found: "${args.path}".`);
      }
    }

    const files = collectFilesRecursive(repoDir, rootAbs);
    return { alias, count: files.length, files };
  },

  async overleaf_read_file(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    const absPath = resolveSafeRepoPath(repoDir, args.path);
    const relPath = toPosixRelative(repoDir, absPath);
    const fullContent = readTextFileChecked(absPath, relPath);

    let rawLines = [];
    if (fullContent.length > 0) {
      rawLines = fullContent.split(/\r?\n/);
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "" && /\r?\n$/.test(fullContent)) {
        rawLines.pop();
      }
    }
    const totalLines = rawLines.length;

    const hasSlice = args.startLine !== undefined || args.endLine !== undefined;
    if (!hasSlice) {
      return {
        alias,
        path: relPath,
        totalLines,
        startLine: totalLines > 0 ? 1 : 0,
        endLine: totalLines,
        content: fullContent,
      };
    }

    const startLine = args.startLine ?? 1;
    const endLine = args.endLine ?? totalLines;
    if (!Number.isInteger(startLine) || startLine < 1) {
      throw new Error("startLine must be a positive integer.");
    }
    if (!Number.isInteger(endLine) || endLine < startLine) {
      throw new Error("endLine must be an integer greater than or equal to startLine.");
    }

    const clampedEnd = Math.min(endLine, totalLines);
    const slice = startLine <= totalLines ? rawLines.slice(startLine - 1, clampedEnd) : [];
    return {
      alias,
      path: relPath,
      totalLines,
      startLine: totalLines > 0 ? startLine : 0,
      endLine: clampedEnd,
      content: slice.join("\n"),
    };
  },

  async overleaf_get_structure(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    let preferredMainFile = project.mainFile ?? undefined;
    if (typeof args.mainFile === "string" && args.mainFile.trim()) {
      const absMain = resolveSafeRepoPath(repoDir, args.mainFile.trim());
      preferredMainFile = toPosixRelative(repoDir, absMain);
    }

    const structure = parseLatexStructure(repoDir, preferredMainFile);
    return { alias, ...structure };
  },

  async overleaf_diff(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    const diff = await getStatusAndDiff(repoDir, args.path);
    return { alias, mode: project.mode, ...diff };
  },

  async overleaf_edit_file(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    assertReadWrite(project);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    if (typeof args.oldText !== "string" || args.oldText.length === 0) {
      throw new Error("oldText must be a non-empty string.");
    }
    if (typeof args.newText !== "string") {
      throw new Error("newText must be a string.");
    }

    const absPath = resolveSafeRepoPath(repoDir, args.path);
    const relPath = toPosixRelative(repoDir, absPath);
    const original = readTextFileChecked(absPath, relPath);

    const parts = original.split(args.oldText);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      throw new Error(`oldText was not found in "${relPath}".`);
    }
    if (!args.replaceAll && occurrences > 1) {
      throw new Error(
        `oldText matched ${occurrences} times in "${relPath}". Provide more surrounding context or set replaceAll: true.`,
      );
    }

    const colorEdits = args.colorEdits === true;
    const effectiveNewText =
      colorEdits && args.autoWrapPlainProse === true ? wrapPlainProse(args.newText) : args.newText;

    const candidateContent = args.replaceAll
      ? parts.join(effectiveNewText)
      : parts[0] + effectiveNewText + parts.slice(1).join(args.oldText);
    const replacements = args.replaceAll ? occurrences : 1;

    let finalTargetContent = candidateContent;
    let mainFile = null;
    let preambleUpdated = false;
    let addedXcolor = false;
    let colorHex = null;

    if (colorEdits) {
      // Lint and prepare main.tex preamble in memory BEFORE writing anything to disk.
      const prepared = prepareColorEditsWrite({
        repoDir,
        project,
        targetRelPath: relPath,
        targetCandidateContent: candidateContent,
        color: args.color,
        autoWrapPlainProse: false,
      });
      finalTargetContent = prepared.targetContent;
      mainFile = prepared.mainFile;
      preambleUpdated = prepared.preambleUpdated;
      addedXcolor = prepared.addedXcolor;
      colorHex = prepared.colorHex;

      fs.writeFileSync(absPath, finalTargetContent, "utf8");
      if (prepared.mainAbsPath && prepared.mainContentToWrite !== null) {
        fs.writeFileSync(prepared.mainAbsPath, prepared.mainContentToWrite, "utf8");
      }
    } else {
      fs.writeFileSync(absPath, finalTargetContent, "utf8");
    }

    const diff = await getStatusAndDiff(repoDir);
    return {
      alias,
      path: relPath,
      replacements,
      colorEdits,
      preambleUpdated,
      mainFile,
      addedXcolor,
      colorHex,
      diff,
    };
  },

  async overleaf_write_file(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    assertReadWrite(project);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    if (typeof args.content !== "string") {
      throw new Error("content must be a string.");
    }

    const absPath = resolveSafeRepoPath(repoDir, args.path);
    const realRepoDir = fs.realpathSync(repoDir);
    if (absPath === realRepoDir) {
      throw new Error(`Destination path must refer to a file inside repository: "${args.path}".`);
    }
    const relPath = toPosixRelative(repoDir, absPath);

    const colorEdits = args.colorEdits === true;
    let finalContent = args.content;
    let mainFile = null;
    let preambleUpdated = false;
    let addedXcolor = false;
    let colorHex = null;

    if (colorEdits) {
      const prepared = prepareColorEditsWrite({
        repoDir,
        project,
        targetRelPath: relPath,
        targetCandidateContent: args.content,
        color: args.color,
        autoWrapPlainProse: args.autoWrapPlainProse === true,
      });
      finalContent = prepared.targetContent;
      mainFile = prepared.mainFile;
      preambleUpdated = prepared.preambleUpdated;
      addedXcolor = prepared.addedXcolor;
      colorHex = prepared.colorHex;

      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, finalContent, "utf8");
      if (prepared.mainAbsPath && prepared.mainContentToWrite !== null) {
        fs.writeFileSync(prepared.mainAbsPath, prepared.mainContentToWrite, "utf8");
      }
    } else {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, finalContent, "utf8");
    }

    const bytesWritten = Buffer.byteLength(finalContent, "utf8");
    const diff = await getStatusAndDiff(repoDir);
    return {
      alias,
      path: relPath,
      bytesWritten,
      colorEdits,
      preambleUpdated,
      mainFile,
      addedXcolor,
      colorHex,
      diff,
    };
  },

  async overleaf_upload_asset(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    assertReadWrite(project);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    if (typeof args.sourceLocalPath !== "string" || !args.sourceLocalPath.trim()) {
      throw new Error("sourceLocalPath must be a non-empty string.");
    }

    let destPath = typeof args.destPath === "string" ? args.destPath.trim() : "";
    if (!destPath) {
      let mainContent;
      const mainFile = detectMainTexFile(repoDir, project.mainFile);
      if (mainFile) {
        try {
          mainContent = fs.readFileSync(resolveSafeRepoPath(repoDir, mainFile), "utf8");
        } catch {
          mainContent = undefined;
        }
      }
      const figuresDir = detectFiguresDir(repoDir, mainContent);
      const baseName = path.basename(args.sourceLocalPath.trim());
      if (!baseName || baseName === "." || baseName === "..") {
        throw new Error(`Cannot derive asset filename from "${args.sourceLocalPath}".`);
      }
      destPath = path.posix.join(figuresDir, baseName);
    }

    const staged = await stageAsset(repoDir, args.sourceLocalPath.trim(), destPath);
    const width =
      typeof args.width === "string" && args.width.trim() ? args.width.trim() : "\\linewidth";
    const includegraphics = `\\includegraphics[width=${width}]{${staged.destRelPath}}`;

    const figureLines = ["\\begin{figure}[htbp]", "  \\centering", `  ${includegraphics}`];
    if (typeof args.caption === "string" && args.caption.trim()) {
      figureLines.push(`  \\caption{${args.caption.trim()}}`);
    }
    if (typeof args.label === "string" && args.label.trim()) {
      figureLines.push(`  \\label{${args.label.trim()}}`);
    }
    figureLines.push("\\end{figure}");
    const figureSnippet = figureLines.join("\n");

    const diff = await getStatusAndDiff(repoDir);
    return {
      alias,
      destPath: staged.destRelPath,
      sizeBytes: staged.sizeBytes,
      warning: staged.warning,
      includegraphics,
      figureSnippet,
      diff,
    };
  },

  async overleaf_discard_changes(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    assertReadWrite(project);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    const result = await discardChanges(repoDir, args.path);
    return { alias, reverted: result.reverted };
  },

  async overleaf_manage_ai_edits(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    const action = args.action;
    if (action !== "list" && action !== "accept" && action !== "toggle_visibility") {
      throw new Error(
        `Invalid action "${String(action)}". Use "list", "accept", or "toggle_visibility".`,
      );
    }

    if (action === "list") {
      let texFiles;
      if (typeof args.path === "string" && args.path.trim()) {
        const absPath = resolveSafeRepoPath(repoDir, args.path.trim());
        texFiles = [toPosixRelative(repoDir, absPath)];
      } else {
        texFiles = collectFilesRecursive(repoDir, fs.realpathSync(repoDir), {
          extensionFilter: ".tex",
        });
      }

      const edits = [];
      for (const relPath of texFiles) {
        const absPath = resolveSafeRepoPath(repoDir, relPath);
        const content = readTextFileChecked(absPath, relPath);
        edits.push(...findAiEdits(content, relPath));
      }
      return { alias, count: edits.length, edits };
    }

    // Mutating actions require read-write mode.
    assertReadWrite(project);

    if (action === "toggle_visibility") {
      if (typeof args.visible !== "boolean") {
        throw new Error('toggle_visibility requires a boolean "visible" argument.');
      }
      const mainFile = detectMainTexFile(repoDir, project.mainFile);
      if (!mainFile) {
        throw new Error("Could not detect a main .tex file in repository.");
      }
      const mainAbs = resolveSafeRepoPath(repoDir, mainFile);
      const mainContent = readTextFileChecked(mainAbs, mainFile);
      const toggled = toggleAiColorVisibility(mainContent, args.visible);
      if (toggled.changed) {
        fs.writeFileSync(mainAbs, toggled.content, "utf8");
      }
      const diff = await getStatusAndDiff(repoDir);
      return {
        alias,
        mainFile,
        visible: toggled.visible,
        changed: toggled.changed,
        diff,
      };
    }

    // action === "accept"
    let indices = undefined;
    if (args.indices !== undefined) {
      if (!Array.isArray(args.indices) || !args.indices.every((n) => Number.isInteger(n) && n >= 0)) {
        throw new Error('"indices" must be an array of non-negative integers.');
      }
      if (typeof args.path !== "string" || !args.path.trim()) {
        throw new Error('"path" is required when specifying "indices" for accept.');
      }
      indices = args.indices;
    }

    const allTexFiles = collectFilesRecursive(repoDir, fs.realpathSync(repoDir), {
      extensionFilter: ".tex",
    });

    let targetFiles;
    if (typeof args.path === "string" && args.path.trim()) {
      const absPath = resolveSafeRepoPath(repoDir, args.path.trim());
      targetFiles = [toPosixRelative(repoDir, absPath)];
    } else {
      targetFiles = allTexFiles;
    }

    // Validate and compute updates in memory first so unbalanced spans leave disk untouched.
    const plannedWrites = [];
    let acceptedCount = 0;

    for (const relPath of targetFiles) {
      const absPath = resolveSafeRepoPath(repoDir, relPath);
      const content = readTextFileChecked(absPath, relPath);
      const res = acceptAiEdits(content, indices);
      if (res.acceptedCount > 0) {
        plannedWrites.push({ relPath, absPath, content: res.content });
        acceptedCount += res.acceptedCount;
      }
    }

    const modifiedFiles = [];
    for (const write of plannedWrites) {
      fs.writeFileSync(write.absPath, write.content, "utf8");
      modifiedFiles.push(write.relPath);
    }

    // Re-scan ALL .tex files across the project to compute totalRemainingAcrossProject.
    let totalRemainingAcrossProject = 0;
    for (const relPath of allTexFiles) {
      const absPath = resolveSafeRepoPath(repoDir, relPath);
      const content = readTextFileChecked(absPath, relPath);
      totalRemainingAcrossProject += findAiEdits(content, relPath).length;
    }

    let preambleRemoved = false;
    const mainFile = detectMainTexFile(repoDir, project.mainFile);
    if (mainFile) {
      const mainAbs = resolveSafeRepoPath(repoDir, mainFile);
      const mainContent = readTextFileChecked(mainAbs, mainFile);
      const cleanup = removeAiColorPreambleIfUnused(mainContent, totalRemainingAcrossProject);
      if (cleanup.removed) {
        fs.writeFileSync(mainAbs, cleanup.content, "utf8");
        preambleRemoved = true;
        if (!modifiedFiles.includes(mainFile)) {
          modifiedFiles.push(mainFile);
        }
      }
    }

    const diff = await getStatusAndDiff(repoDir);
    return {
      alias,
      acceptedCount,
      totalRemainingAcrossProject,
      modifiedFiles,
      preambleRemoved,
      diff,
    };
  },

  async overleaf_push(args, dataDir) {
    const project = getProject(dataDir, args.alias);
    assertReadWrite(project);
    const alias = project.alias ?? validateAlias(args.alias);
    const repoDir = getRepoDir(dataDir, alias);
    assertRepoExists(repoDir, alias);

    if (args.approvedByUser !== true) {
      throw new Error(
        "Push blocked: approvedByUser must be explicitly true after the user reviews the diff and approves pushing to Overleaf.",
      );
    }
    if (typeof args.commitMessage !== "string" || !args.commitMessage.trim()) {
      throw new Error("Push blocked: a non-empty commitMessage is required.");
    }

    const auth = resolveAuthForProject(project, dataDir);
    const result = await commitAndPush(repoDir, auth, args.commitMessage, {
      tokenEnvVar: project.tokenEnvVar,
    });
    return { alias, commitHash: result.commitHash, summary: result.summary };
  },
};

function sendJsonRpc(message) {
  try {
    process.stdout.write(JSON.stringify(message) + "\n");
  } catch (err) {
    process.stderr.write(`overleaf-git stdout write error: ${err.message}\n`);
  }
}

function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendJsonRpc({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMessage(rawLine) {
  if (!rawLine || !rawLine.trim()) {
    return;
  }

  let msg;
  try {
    msg = JSON.parse(rawLine);
  } catch {
    sendError(null, -32700, "Parse error: invalid JSON.");
    return;
  }

  if (!isPlainObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    const id = msg && Object.prototype.hasOwnProperty.call(msg, "id") ? msg.id : null;
    sendError(id, -32600, "Invalid Request.");
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
  if (!hasId) {
    // Notifications (e.g., notifications/initialized) require no response.
    return;
  }

  const { id, method, params } = msg;

  try {
    if (method === "initialize") {
      const requestedVersion =
        isPlainObject(params) && typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : null;
      const protocolVersion =
        requestedVersion && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION;
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { ...SERVER_INFO },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string") {
        sendError(id, -32602, "Invalid params: expected tool name string.");
        return;
      }
      const toolName = params.name;
      const handler = Object.prototype.hasOwnProperty.call(HANDLERS, toolName)
        ? HANDLERS[toolName]
        : null;
      if (!handler) {
        sendError(id, -32602, `Unknown tool: "${toolName}".`);
        return;
      }

      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(rawArgs)) {
        sendError(id, -32602, "Invalid params: tool arguments must be an object.");
        return;
      }

      const dataDir = resolveDataDir(process.env);
      try {
        const result = await handler(rawArgs, dataDir);
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        });
      } catch (toolErr) {
        const extraSecrets = [];
        if (
          typeof rawArgs.tokenEnvVar === "string" &&
          ENV_VAR_NAME_RE.test(rawArgs.tokenEnvVar.trim())
        ) {
          pushSecretWithTrimmed(extraSecrets, process.env[rawArgs.tokenEnvVar.trim()]);
        }
        const secrets = collectKnownSecrets(dataDir, extraSecrets);
        const safeMessage = redactSecrets(toolErr?.message ?? String(toolErr), secrets);
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify({ error: safeMessage }, null, 2) }],
          isError: true,
        });
      }
      return;
    }

    sendError(id, -32601, `Method not found: "${method}".`);
  } catch (err) {
    const dataDir = resolveDataDir(process.env);
    const safeMessage = redactSecrets(err?.message ?? String(err), collectKnownSecrets(dataDir));
    sendError(id, -32603, safeMessage);
  }
}

function main() {
  process.stdout.on("error", (err) => {
    if (err && err.code === "EPIPE") {
      process.exit(0);
    }
    process.stderr.write(`overleaf-git stdout error: ${err?.message ?? String(err)}\n`);
  });

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let queue = Promise.resolve();
  rl.on("line", (line) => {
    queue = queue
      .then(() => handleMessage(line))
      .catch((err) => {
        process.stderr.write(`overleaf-git unhandled error: ${err?.message ?? String(err)}\n`);
      });
  });

  rl.on("close", () => {
    queue.finally(() => {
      // Allow process to exit naturally once pending work finishes.
    });
  });
}

main();
