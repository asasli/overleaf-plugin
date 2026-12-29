import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";

import { resolveSafeRepoPath } from "./registry.mjs";

export const ALLOWED_ASSET_EXTENSIONS = new Set([
  ".png",
  ".pdf",
  ".svg",
  ".jpg",
  ".jpeg",
  ".eps",
  ".tikz",
  ".csv",
]);

export const ASSET_SOFT_WARN_BYTES = 10 * 1024 * 1024;
export const ASSET_HARD_CAP_BYTES = 50 * 1024 * 1024;

const BINARY_ASSET_EXTENSIONS = new Set([
  ".png",
  ".pdf",
  ".svg",
  ".jpg",
  ".jpeg",
  ".eps",
  ".gif",
  ".webp",
]);

const CONFLICT_XY_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/**
 * Replace literal and URL-encoded occurrences of non-empty secrets with [REDACTED].
 *
 * @param {string} text
 * @param {Array<string | null | undefined>} secrets
 * @returns {string}
 */
export function redactSecrets(text, secrets = []) {
  let result = typeof text === "string" ? text : String(text ?? "");
  if (!Array.isArray(secrets) || secrets.length === 0) {
    return result;
  }

  const expanded = new Set();
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      expanded.add(secret);
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) {
        expanded.add(encoded);
      }
    }
  }

  const sorted = [...expanded].sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

/**
 * Resolve host-scoped Git credentials for a project.
 * OVERLEAF_GIT_TOKEN (from env or <dataDir>/credentials.json mode 0600) is strictly
 * returned only for https://git.overleaf.com remotes.
 *
 * @param {object} project
 * @param {string} dataDir
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ username: string, token: string } | null}
 */
export function resolveAuthForProject(project, dataDir, env = process.env) {
  if (!project || typeof project.gitUrl !== "string") {
    return null;
  }
  if (project.authMode === "credential-helper") {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(project.gitUrl);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "git.overleaf.com" ||
    (parsed.port !== "" && parsed.port !== "443")
  ) {
    return null;
  }

  const envVarName =
    typeof project.tokenEnvVar === "string" && project.tokenEnvVar.trim()
      ? project.tokenEnvVar.trim()
      : "OVERLEAF_GIT_TOKEN";

  const envToken = env && typeof env[envVarName] === "string" ? env[envVarName].trim() : "";
  if (envToken) {
    return { username: "git", token: envToken };
  }

  if (typeof dataDir !== "string" || !dataDir) {
    return null;
  }

  const candidatePaths = [path.join(path.resolve(dataDir), "credentials.json")];
  const hasExplicitDataDirOverride =
    env && typeof env.OVERLEAF_DATA_DIR === "string" && env.OVERLEAF_DATA_DIR.trim() !== "";
  if (!hasExplicitDataDirOverride) {
    const sharedCredsPath = path.join(os.homedir(), ".antigravity-overleaf", "credentials.json");
    if (sharedCredsPath !== candidatePaths[0]) {
      candidatePaths.push(sharedCredsPath);
    }
  }

  for (const credsPath of candidatePaths) {
    let stat;
    try {
      stat = fs.statSync(credsPath);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        continue;
      }
      throw err;
    }

    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      throw new Error(
        `Insecure permissions on "${credsPath}"; credentials.json must have mode 0600.`,
      );
    }

    const parsedCreds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
    if (!parsedCreds || typeof parsedCreds !== "object" || Array.isArray(parsedCreds)) {
      throw new Error(`Invalid credentials.json format at "${credsPath}".`);
    }

    const rawFileToken =
      typeof parsedCreds[envVarName] === "string"
        ? parsedCreds[envVarName]
        : "";
    const fileToken = rawFileToken.trim();
    if (fileToken) {
      return { username: "git", token: fileToken };
    }
  }

  return null;
}

export function createAskpassScript() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "overleaf-askpass-"));
  fs.chmodSync(dir, 0o700);
  const scriptPath = path.join(dir, "askpass.sh");
  const script = [
    "#!/bin/sh",
    '[ -n "$OVERLEAF_ASKPASS_HOST" ] || exit 1',
    "prefix_user=\"Username for 'https://\"",
    "prefix_pass=\"Password for 'https://\"",
    'case "$1" in',
    '  "$prefix_user"*)',
    "    kind=user",
    '    rest=${1#"$prefix_user"}',
    "    ;;",
    '  "$prefix_pass"*)',
    "    kind=pass",
    '    rest=${1#"$prefix_pass"}',
    "    ;;",
    "  *)",
    "    exit 1",
    "    ;;",
    "esac",
    'case "$rest" in',
    '  *"\'"*) ;;',
    "  *) exit 1 ;;",
    "esac",
    "authority=${rest%%\\'*}",
    'case "$authority" in',
    '  */*|*\\?*|*\\#*|*\\\\*|*" "*) exit 1 ;;',
    "esac",
    "hostport=${authority##*@}",
    'case "$hostport" in',
    '  "$OVERLEAF_ASKPASS_HOST"|"$OVERLEAF_ASKPASS_HOST:443")',
    '    if [ "$kind" = user ]; then',
    '      printf \'%s\\n\' "$OVERLEAF_ASKPASS_USER"',
    "    else",
    '      printf \'%s\\n\' "$OVERLEAF_ASKPASS_TOKEN"',
    "    fi",
    "    ;;",
    "  *)",
    "    exit 1",
    "    ;;",
    "esac",
    "",
  ].join("\n");
  fs.writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);
  return { dir, scriptPath };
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

function runGit(
  args,
  {
    cwd,
    auth = null,
    allowFailure = false,
    tokenEnvVar = null,
    extraEnvVarsToStrip = [],
    extraSecrets = [],
  } = {},
) {
  const env = { ...process.env };
  const varsToStrip = new Set([
    "OVERLEAF_GIT_TOKEN",
    "OVERLEAF_ASKPASS_USER",
    "OVERLEAF_ASKPASS_TOKEN",
    "OVERLEAF_ASKPASS_HOST",
  ]);
  if (typeof tokenEnvVar === "string" && tokenEnvVar.trim()) {
    varsToStrip.add(tokenEnvVar.trim());
  }
  if (Array.isArray(extraEnvVarsToStrip)) {
    for (const varName of extraEnvVarsToStrip) {
      if (typeof varName === "string" && varName.trim()) {
        varsToStrip.add(varName.trim());
      }
    }
  }

  const secretsToRedact = [];
  if (auth && typeof auth.token === "string") {
    pushSecretWithTrimmed(secretsToRedact, auth.token);
  }
  if (Array.isArray(extraSecrets)) {
    for (const secret of extraSecrets) {
      pushSecretWithTrimmed(secretsToRedact, secret);
    }
  }
  // Never pass OVERLEAF_GIT_TOKEN or custom tokenEnvVar implicitly to git subprocesses.
  for (const varName of varsToStrip) {
    if (!varName.startsWith("OVERLEAF_ASKPASS_") && typeof process.env[varName] === "string") {
      pushSecretWithTrimmed(secretsToRedact, process.env[varName]);
    }
    delete env[varName];
  }
  env.GIT_TERMINAL_PROMPT = "0";

  let askpass = null;
  let fullArgs = args;
  if (auth && typeof auth.token === "string" && auth.token.length > 0) {
    const allowedHost = (
      typeof auth.allowedHost === "string" && auth.allowedHost.trim()
        ? auth.allowedHost.trim()
        : "git.overleaf.com"
    ).toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(allowedHost)) {
      return Promise.reject(new Error(`Invalid auth allowedHost: "${allowedHost}".`));
    }
    askpass = createAskpassScript();
    env.GIT_ASKPASS = askpass.scriptPath;
    env.OVERLEAF_ASKPASS_USER = auth.username || "git";
    env.OVERLEAF_ASKPASS_TOKEN = auth.token;
    env.OVERLEAF_ASKPASS_HOST = allowedHost;
    fullArgs = [
      "-c",
      "credential.helper=",
      "-c",
      "http.followRedirects=initial",
      ...args,
    ];
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (askpass) {
        try {
          fs.rmSync(askpass.dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of ephemeral askpass script.
        }
      }
    };

    try {
      execFile(
        "git",
        fullArgs,
        { cwd, env, maxBuffer: 20 * 1024 * 1024, encoding: "utf8" },
        (error, stdout, stderr) => {
          cleanup();
          const out = stdout ?? "";
          const errOut = stderr ?? "";

          if (!error) {
            resolve({ exitCode: 0, stdout: out, stderr: errOut });
            return;
          }

          const safeStdout = redactSecrets(out, secretsToRedact);
          const safeStderr = redactSecrets(errOut, secretsToRedact);

          if (allowFailure) {
            resolve({
              exitCode: typeof error.code === "number" ? error.code : 1,
              stdout: safeStdout,
              stderr: safeStderr,
            });
            return;
          }

          const detail =
            safeStderr.trim() ||
            safeStdout.trim() ||
            redactSecrets(error.message, secretsToRedact);
          const wrapped = new Error(`git ${args[0]} failed: ${detail}`);
          wrapped.code = error.code;
          wrapped.stdout = safeStdout;
          wrapped.stderr = safeStderr;
          reject(wrapped);
        },
      );
    } catch (syncErr) {
      cleanup();
      reject(new Error(`git ${args[0]} failed: ${redactSecrets(syncErr.message, secretsToRedact)}`));
    }
  });
}

function toPosixRelPath(repoDir, absPath) {
  return path.relative(fs.realpathSync(repoDir), absPath).split(path.sep).join("/");
}

function parsePorcelainZ(raw) {
  if (!raw) {
    return [];
  }
  const tokens = raw.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    let origPath = null;
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      origPath = tokens[i + 1] || null;
      i += 1;
    }
    entries.push({ xy, x: xy[0], y: xy[1], path: filePath, origPath });
  }
  return entries;
}

async function getStatusEntries(repoDir, scopedRelPath = null) {
  const args = ["status", "--porcelain=v1", "-z", "-uall"];
  if (scopedRelPath && scopedRelPath !== ".") {
    args.push("--", scopedRelPath);
  }
  const { stdout } = await runGit(args, { cwd: repoDir });
  return parsePorcelainZ(stdout);
}

async function hasHeadCommit(repoDir) {
  const result = await runGit(["rev-parse", "--verify", "-q", "HEAD"], {
    cwd: repoDir,
    allowFailure: true,
  });
  return result.exitCode === 0;
}

async function existsInHead(repoDir, relPath) {
  const result = await runGit(["cat-file", "-e", `HEAD:${relPath}`], {
    cwd: repoDir,
    allowFailure: true,
  });
  return result.exitCode === 0;
}

async function getAheadBehind(repoDir) {
  const upstream = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], {
    cwd: repoDir,
    allowFailure: true,
  });
  if (upstream.exitCode !== 0) {
    return { hasUpstream: false, ahead: 0, behind: 0 };
  }
  if (!(await hasHeadCommit(repoDir))) {
    return { hasUpstream: true, ahead: 0, behind: 0 };
  }

  const counts = await runGit(["rev-list", "--left-right", "--count", "HEAD...@{u}"], {
    cwd: repoDir,
    allowFailure: true,
  });
  if (counts.exitCode !== 0) {
    return { hasUpstream: true, ahead: 0, behind: 0 };
  }

  const [aheadStr = "0", behindStr = "0"] = counts.stdout.trim().split(/\s+/);
  return {
    hasUpstream: true,
    ahead: Number.parseInt(aheadStr, 10) || 0,
    behind: Number.parseInt(behindStr, 10) || 0,
  };
}

async function getStashRef(repoDir) {
  const res = await runGit(["rev-parse", "--verify", "-q", "refs/stash"], {
    cwd: repoDir,
    allowFailure: true,
  });
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

function formatEntryStatus(entry) {
  if (entry.xy === "??") {
    return "untracked";
  }
  if (CONFLICT_XY_CODES.has(entry.xy)) {
    return "conflict";
  }
  if (entry.x === "R" || entry.y === "R") {
    return "renamed";
  }
  if (entry.x === "D" || entry.y === "D") {
    return "deleted";
  }
  if (entry.x === "A") {
    return "added";
  }
  return "modified";
}

async function collectConflictDetails(repoDir) {
  const diffUnmerged = await runGit(["diff", "--name-only", "--diff-filter=U", "-z"], {
    cwd: repoDir,
    allowFailure: true,
  });
  const fileSet = new Set(
    diffUnmerged.stdout
      .split("\0")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  if (fileSet.size === 0) {
    const entries = await getStatusEntries(repoDir);
    for (const entry of entries) {
      if (CONFLICT_XY_CODES.has(entry.xy)) {
        fileSet.add(entry.path);
      }
    }
  }

  const conflictedFiles = [...fileSet].sort();
  const conflictDetails = conflictedFiles.map((file) => {
    let excerpt = "";
    try {
      const absPath = resolveSafeRepoPath(repoDir, file);
      const ext = path.extname(file).toLowerCase();
      if (BINARY_ASSET_EXTENSIONS.has(ext)) {
        excerpt = "(binary or unreadable conflicted file)";
      } else {
        const buf = fs.readFileSync(absPath);
        if (buf.includes(0)) {
          excerpt = "(binary or unreadable conflicted file)";
        } else {
          const content = buf.toString("utf8");
          const lines = content.split(/\r?\n/);
          const startIdx = lines.findIndex((line) => line.startsWith("<<<<<<<"));
          if (startIdx >= 0) {
            const endIdx = lines.findIndex((line, idx) => idx > startIdx && line.startsWith(">>>>>>>"));
            const sliceEnd = endIdx >= 0 ? Math.min(endIdx + 1, startIdx + 25) : startIdx + 15;
            excerpt = lines.slice(Math.max(0, startIdx - 1), sliceEnd).join("\n");
          } else {
            excerpt = lines.slice(0, 10).join("\n");
          }
        }
      }
    } catch {
      excerpt = "(binary or unreadable conflicted file)";
    }
    return { file, excerpt };
  });

  return { conflictedFiles, conflictDetails };
}

function parseStashPopCollisionFiles(output) {
  if (typeof output !== "string" || !output) {
    return [];
  }
  const files = new Set();
  const lines = output.split(/\r?\n/);
  let inUntrackedBlock = false;

  for (const rawLine of lines) {
    const alreadyExistsMatch = rawLine.match(/^\s*(.+?)\s+already exists, no checkout\s*$/);
    if (alreadyExistsMatch && alreadyExistsMatch[1]) {
      files.add(alreadyExistsMatch[1].trim());
      continue;
    }

    if (/would be overwritten by (?:merge|checkout):/i.test(rawLine)) {
      inUntrackedBlock = true;
      continue;
    }

    if (inUntrackedBlock) {
      if (/^\s+(.+)$/.test(rawLine)) {
        const candidate = rawLine.trim();
        if (candidate) {
          files.add(candidate);
        }
      } else {
        inUntrackedBlock = false;
      }
    }
  }

  return [...files].sort();
}

function buildRunGitOpts(options = {}) {
  return {
    tokenEnvVar: options?.tokenEnvVar ?? null,
    extraEnvVarsToStrip: options?.extraEnvVarsToStrip ?? [],
    extraSecrets: options?.extraSecrets ?? [],
  };
}

/**
 * Clone a remote Overleaf or bare Git repository into repoDir.
 *
 * @param {string} gitUrl
 * @param {string} repoDir
 * @param {{ username: string, token: string } | null} auth
 * @param {{ tokenEnvVar?: string | null, extraEnvVarsToStrip?: string[], extraSecrets?: string[] }} [options]
 */
export async function cloneProject(gitUrl, repoDir, auth = null, options = {}) {
  if (typeof gitUrl !== "string" || !gitUrl.trim() || gitUrl.trim().startsWith("-")) {
    throw new Error("Invalid git URL for clone.");
  }
  if (typeof repoDir !== "string" || !repoDir.trim()) {
    throw new Error("Invalid destination repository directory.");
  }

  const resolvedRepoDir = path.resolve(repoDir);
  fs.mkdirSync(path.dirname(resolvedRepoDir), { recursive: true, mode: 0o700 });
  await runGit(["clone", "--", gitUrl.trim(), resolvedRepoDir], {
    auth,
    ...buildRunGitOpts(options),
  });
}

/**
 * Fetch and pull remote updates with safe conflict and dirty-tree handling.
 *
 * @param {string} repoDir
 * @param {{ username: string, token: string } | null} auth
 * @param {"abort" | "stash_and_pull"} [strategy]
 * @param {{ tokenEnvVar?: string | null, extraEnvVarsToStrip?: string[], extraSecrets?: string[] }} [options]
 */
export async function pullProject(repoDir, auth = null, strategy = "abort", options = {}) {
  if (strategy !== "abort" && strategy !== "stash_and_pull") {
    throw new Error(`Unsupported pull strategy "${strategy}". Use "abort" or "stash_and_pull".`);
  }

  const runOpts = buildRunGitOpts(options);
  await runGit(["fetch", "--prune"], { cwd: repoDir, auth, ...runOpts });

  const { hasUpstream, ahead, behind } = await getAheadBehind(repoDir);
  if (!hasUpstream) {
    return {
      status: "up_to_date",
      ahead: 0,
      behind: 0,
      message: "No upstream tracking branch configured.",
    };
  }

  const entries = await getStatusEntries(repoDir);
  const dirty = entries.length > 0;

  if (dirty && strategy === "abort") {
    return {
      status: "dirty_aborted",
      ahead,
      behind,
      message:
        "Working tree has local changes; pull aborted. Re-run with strategy=\"stash_and_pull\" or discard/commit changes first.",
    };
  }

  if (behind === 0) {
    return {
      status: "up_to_date",
      ahead,
      behind: 0,
      message:
        ahead > 0
          ? `Already up to date with remote (${ahead} local commit(s) ahead).`
          : dirty
            ? "Already up to date with remote; local changes kept."
            : "Already up to date with remote.",
    };
  }

  if (!dirty) {
    const mergeRes = await runGit(["merge", "--no-edit", "@{u}"], {
      cwd: repoDir,
      allowFailure: true,
      ...runOpts,
    });
    if (mergeRes.exitCode !== 0) {
      const { conflictedFiles, conflictDetails } = await collectConflictDetails(repoDir);
      if (conflictedFiles.length > 0) {
        return {
          status: "conflict",
          ahead,
          behind,
          conflictedFiles,
          conflictDetails,
          message: `Merge conflict while pulling ${behind} commit(s) in: ${conflictedFiles.join(", ")}.`,
        };
      }
      throw new Error(`git merge failed: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`);
    }
    const updated = await getAheadBehind(repoDir);
    return {
      status: "pulled",
      ahead: updated.ahead,
      behind: updated.behind,
      message: `Pulled ${behind} commit(s) from remote.`,
    };
  }

  // strategy === "stash_and_pull" with dirty tree and behind > 0
  const stashBefore = await getStashRef(repoDir);
  await runGit(["stash", "push", "-u", "-m", "overleaf-plugin-auto-stash"], {
    cwd: repoDir,
    ...runOpts,
  });
  const stashAfter = await getStashRef(repoDir);
  const createdStash = Boolean(stashAfter && stashAfter !== stashBefore);

  const mergeRes = await runGit(["merge", "--no-edit", "@{u}"], {
    cwd: repoDir,
    allowFailure: true,
    ...runOpts,
  });
  if (mergeRes.exitCode !== 0) {
    const { conflictedFiles, conflictDetails } = await collectConflictDetails(repoDir);
    if (conflictedFiles.length > 0) {
      return {
        status: "conflict",
        ahead,
        behind,
        conflictedFiles,
        conflictDetails,
        message:
          `Merge conflict while pulling ${behind} commit(s) in: ${conflictedFiles.join(", ")}.` +
          (createdStash ? " Local changes remain saved in git stash." : ""),
      };
    }
    throw new Error(
      `git merge failed: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}` +
        (createdStash ? " Local changes remain saved in git stash." : ""),
    );
  }

  if (createdStash) {
    const popRes = await runGit(["stash", "pop"], {
      cwd: repoDir,
      allowFailure: true,
      ...runOpts,
    });
    if (popRes.exitCode !== 0) {
      const { conflictedFiles, conflictDetails } = await collectConflictDetails(repoDir);
      const updated = await getAheadBehind(repoDir);
      if (conflictedFiles.length > 0) {
        return {
          status: "conflict",
          ahead: updated.ahead,
          behind: updated.behind,
          conflictedFiles,
          conflictDetails,
          message:
            `Conflict while reapplying local changes in: ${conflictedFiles.join(", ")}. ` +
            "Stash entry was preserved so no work is lost.",
        };
      }
      const collisionFiles = parseStashPopCollisionFiles(`${popRes.stderr}\n${popRes.stdout}`);
      if (collisionFiles.length > 0) {
        return {
          status: "conflict",
          ahead: updated.ahead,
          behind: updated.behind,
          conflictedFiles: collisionFiles,
          conflictDetails: collisionFiles.map((file) => ({
            file,
            excerpt:
              "Untracked local file collides with remote file; local version is preserved in git stash.",
          })),
          message:
            `Conflict while reapplying local changes in: ${collisionFiles.join(", ")}. ` +
            "Stash entry was preserved so no work is lost.",
        };
      }
      throw new Error(
        `Failed to reapply stashed changes: ${popRes.stderr.trim() || popRes.stdout.trim()}. ` +
          "Stash entry was preserved so no work is lost.",
      );
    }
  }

  const updated = await getAheadBehind(repoDir);
  return {
    status: "reconciled",
    ahead: updated.ahead,
    behind: updated.behind,
    message: `Pulled ${behind} commit(s) and cleanly reconciled local changes.`,
  };
}

/**
 * Inspect working-tree status, unified text diff, binary asset sizes, and untracked files.
 *
 * @param {string} repoDir
 * @param {string} [relPath]
 */
export async function getStatusAndDiff(repoDir, relPath) {
  let scopedRelPath = null;
  if (relPath !== undefined && relPath !== null && relPath !== "") {
    const absTarget = resolveSafeRepoPath(repoDir, relPath);
    const rel = toPosixRelPath(repoDir, absTarget);
    scopedRelPath = rel || ".";
  }

  const entries = await getStatusEntries(repoDir, scopedRelPath);
  const dirty = entries.length > 0;
  const untrackedFiles = entries.filter((entry) => entry.xy === "??").map((entry) => entry.path);

  const hasHead = await hasHeadCommit(repoDir);
  const diffPathArgs = scopedRelPath && scopedRelPath !== "." ? ["--", scopedRelPath] : [];

  let textDiff = "";
  let numstatOutput = "";
  if (hasHead) {
    const diffRes = await runGit(["diff", "HEAD", "--no-color", ...diffPathArgs], {
      cwd: repoDir,
    });
    textDiff = diffRes.stdout;
    const numRes = await runGit(["diff", "HEAD", "--numstat", "-z", ...diffPathArgs], {
      cwd: repoDir,
    });
    numstatOutput = numRes.stdout;
  } else {
    const stagedDiff = await runGit(["diff", "--cached", "--no-color", ...diffPathArgs], {
      cwd: repoDir,
    });
    const workDiff = await runGit(["diff", "--no-color", ...diffPathArgs], { cwd: repoDir });
    textDiff = [stagedDiff.stdout, workDiff.stdout].filter(Boolean).join("\n");
    const numRes = await runGit(["diff", "--cached", "--numstat", "-z", ...diffPathArgs], {
      cwd: repoDir,
    });
    numstatOutput = numRes.stdout;
  }

  const gitBinaryPaths = new Set();
  if (numstatOutput) {
    const parts = numstatOutput.split("\0");
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part) {
        continue;
      }
      const match = part.match(/^-\t-\t(.*)$/);
      if (match) {
        const filePath = match[1];
        if (!filePath && parts[i + 2]) {
          // Rename format in -z mode: "-\t-\t\0old\0new"
          gitBinaryPaths.add(parts[i + 2]);
          i += 2;
        } else if (filePath) {
          gitBinaryPaths.add(filePath);
        }
      }
    }
  }

  const binaryAssets = [];
  for (const entry of entries) {
    const ext = path.extname(entry.path).toLowerCase();
    if (!BINARY_ASSET_EXTENSIONS.has(ext) && !gitBinaryPaths.has(entry.path)) {
      continue;
    }

    let sizeBytes = 0;
    try {
      const absPath = resolveSafeRepoPath(repoDir, entry.path);
      const stat = fs.statSync(absPath);
      sizeBytes = stat.isFile() ? stat.size : 0;
    } catch {
      sizeBytes = 0;
    }

    binaryAssets.push({
      path: entry.path,
      status: formatEntryStatus(entry),
      sizeBytes,
    });
  }

  return { dirty, textDiff, binaryAssets, untrackedFiles };
}

/**
 * Copy a local plot/figure asset into repoDir with extension allowlist and size checks.
 *
 * @param {string} repoDir
 * @param {string} sourceLocalPath
 * @param {string} destRelPath
 * @returns {Promise<{ destRelPath: string, sizeBytes: number, warning: string | null }>}
 */
export async function stageAsset(repoDir, sourceLocalPath, destRelPath) {
  if (typeof sourceLocalPath !== "string" || !sourceLocalPath.trim()) {
    throw new Error("Invalid sourceLocalPath for asset upload.");
  }

  const resolvedSource = path.resolve(sourceLocalPath);
  let stat;
  try {
    stat = fs.statSync(resolvedSource);
  } catch (err) {
    throw new Error(`Source asset not found: "${sourceLocalPath}" (${err.message}).`);
  }
  if (!stat.isFile()) {
    throw new Error(`Source asset is not a regular file: "${sourceLocalPath}".`);
  }

  const resolvedDest = resolveSafeRepoPath(repoDir, destRelPath);
  const realRepoDir = fs.realpathSync(repoDir);
  if (resolvedDest === realRepoDir) {
    throw new Error(`Destination path must refer to a file inside repository: "${destRelPath}".`);
  }

  const destExt = path.extname(resolvedDest).toLowerCase();
  if (!ALLOWED_ASSET_EXTENSIONS.has(destExt)) {
    throw new Error(
      `Asset extension "${destExt || "(none)"}" is not allowed. Allowed: ${[...ALLOWED_ASSET_EXTENSIONS].join(", ")}.`,
    );
  }

  const srcExt = path.extname(resolvedSource).toLowerCase();
  if (srcExt && !ALLOWED_ASSET_EXTENSIONS.has(srcExt)) {
    throw new Error(
      `Source file extension "${srcExt}" is not allowed. Allowed: ${[...ALLOWED_ASSET_EXTENSIONS].join(", ")}.`,
    );
  }

  const sizeBytes = stat.size;
  if (sizeBytes > ASSET_HARD_CAP_BYTES) {
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
    throw new Error(
      `Asset size (${sizeMb} MB) exceeds the 50 MB hard cap and cannot be staged.`,
    );
  }

  let warning = null;
  if (sizeBytes > ASSET_SOFT_WARN_BYTES) {
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
    warning = `Large asset warning: file is ${sizeMb} MB (above 10 MB soft limit); Overleaf compilation or Git push may be slow.`;
  }

  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  fs.copyFileSync(resolvedSource, resolvedDest);

  return {
    destRelPath: toPosixRelPath(repoDir, resolvedDest),
    sizeBytes,
    warning,
  };
}

function safeRemoveUntracked(repoDir, entryPath) {
  const realRepoDir = fs.realpathSync(repoDir);
  const candidate = path.resolve(realRepoDir, entryPath);
  if (!candidate.startsWith(realRepoDir + path.sep)) {
    throw new Error(`Refusing to remove path outside repository: "${entryPath}".`);
  }
  if (path.relative(realRepoDir, candidate).split(path.sep).some((s) => s.toLowerCase() === ".git")) {
    throw new Error(`Refusing to remove .git internal path: "${entryPath}".`);
  }
  fs.rmSync(candidate, { recursive: true, force: true });
}

/**
 * Discard local modifications and remove untracked files (including staged plots).
 *
 * @param {string} repoDir
 * @param {string} [relPath]
 * @returns {Promise<{ reverted: string[] }>}
 */
export async function discardChanges(repoDir, relPath) {
  let scopedRelPath = null;
  if (relPath !== undefined && relPath !== null && relPath !== "") {
    const absTarget = resolveSafeRepoPath(repoDir, relPath);
    const rel = toPosixRelPath(repoDir, absTarget);
    scopedRelPath = rel || ".";
  }

  const entries = await getStatusEntries(repoDir, scopedRelPath);
  if (entries.length === 0) {
    return { reverted: [] };
  }

  const hasHead = await hasHeadCommit(repoDir);
  const revertedSet = new Set();

  if (!scopedRelPath || scopedRelPath === ".") {
    if (hasHead) {
      await runGit(["reset", "--mixed", "HEAD"], { cwd: repoDir });
      await runGit(["checkout", "--", "."], { cwd: repoDir });
    } else {
      await runGit(["rm", "-r", "-f", "--cached", "--", "."], {
        cwd: repoDir,
        allowFailure: true,
      });
    }

    for (const entry of entries) {
      revertedSet.add(entry.path);
      if (entry.origPath) {
        revertedSet.add(entry.origPath);
      }
      if (
        entry.xy === "??" ||
        entry.x === "A" ||
        entry.y === "A" ||
        entry.x === "R" ||
        entry.x === "C"
      ) {
        if (!hasHead || !(await existsInHead(repoDir, entry.path))) {
          safeRemoveUntracked(repoDir, entry.path);
        }
      }
    }
  } else {
    for (const entry of entries) {
      revertedSet.add(entry.path);
      if (entry.origPath) {
        revertedSet.add(entry.origPath);
      }

      if (entry.xy === "??") {
        safeRemoveUntracked(repoDir, entry.path);
        continue;
      }

      if (entry.x === "R" || entry.x === "C") {
        const resetPaths = [entry.path];
        if (entry.origPath) {
          resetPaths.push(entry.origPath);
        }
        if (hasHead) {
          await runGit(["reset", "HEAD", "--", ...resetPaths], { cwd: repoDir });
          if (entry.origPath && entry.x === "R") {
            await runGit(["checkout", "--", entry.origPath], { cwd: repoDir });
          }
          if (await existsInHead(repoDir, entry.path)) {
            await runGit(["checkout", "--", entry.path], { cwd: repoDir });
          } else {
            safeRemoveUntracked(repoDir, entry.path);
          }
        } else {
          safeRemoveUntracked(repoDir, entry.path);
        }
        continue;
      }

      if (entry.x === "A" || entry.y === "A") {
        if (hasHead) {
          await runGit(["reset", "HEAD", "--", entry.path], { cwd: repoDir });
          if (await existsInHead(repoDir, entry.path)) {
            await runGit(["checkout", "--", entry.path], { cwd: repoDir });
          } else {
            safeRemoveUntracked(repoDir, entry.path);
          }
        } else {
          await runGit(["rm", "-f", "--cached", "--", entry.path], { cwd: repoDir });
          safeRemoveUntracked(repoDir, entry.path);
        }
        continue;
      }

      if (hasHead) {
        await runGit(["reset", "HEAD", "--", entry.path], { cwd: repoDir });
        await runGit(["checkout", "--", entry.path], { cwd: repoDir });
      }
    }
  }

  return { reverted: [...revertedSet].sort() };
}

/**
 * Fetch remote, verify zero remote drift (no force push), stage all changes, commit, and push.
 *
 * @param {string} repoDir
 * @param {{ username: string, token: string } | null} auth
 * @param {string} commitMessage
 * @param {{ tokenEnvVar?: string | null, extraEnvVarsToStrip?: string[], extraSecrets?: string[] }} [options]
 * @returns {Promise<{ commitHash: string, summary: string }>}
 */
export async function commitAndPush(repoDir, auth, commitMessage, options = {}) {
  if (typeof commitMessage !== "string" || !commitMessage.trim()) {
    throw new Error("A non-empty commit message is required to push.");
  }

  const runOpts = buildRunGitOpts(options);
  await runGit(["fetch", "--prune"], { cwd: repoDir, auth, ...runOpts });

  const { hasUpstream, ahead, behind } = await getAheadBehind(repoDir);
  if (hasUpstream && behind > 0) {
    throw new Error(
      `Remote drift detected: remote is ${behind} commit(s) ahead. ` +
        'Pull remote changes (strategy "abort" or "stash_and_pull") before pushing. Force push is never allowed.',
    );
  }

  const entries = await getStatusEntries(repoDir);
  const conflicted = entries.filter((entry) => CONFLICT_XY_CODES.has(entry.xy));
  if (conflicted.length > 0) {
    const names = conflicted.map((entry) => entry.path).sort();
    throw new Error(
      `Unresolved merge conflicts detected in: ${names.join(", ")}. ` +
        "Resolve all conflicts or discard changes before pushing.",
    );
  }
  const dirty = entries.length > 0;

  if (dirty) {
    await runGit(["add", "-A"], { cwd: repoDir, ...runOpts });
    await runGit(["commit", "-m", commitMessage.trim()], { cwd: repoDir, ...runOpts });
  } else if (ahead === 0) {
    throw new Error("Nothing to commit or push.");
  }

  const { stdout: hashOut } = await runGit(["rev-parse", "HEAD"], { cwd: repoDir, ...runOpts });
  const commitHash = hashOut.trim();
  const shortHash = commitHash.slice(0, 7);

  // Never pass --force / -f / --force-with-lease.
  await runGit(["push"], { cwd: repoDir, auth, ...runOpts });

  const statRes = await runGit(["show", "--stat", "--format=", "HEAD"], {
    cwd: repoDir,
    allowFailure: true,
    ...runOpts,
  });
  const statLines = statRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const statSummary = statLines.length > 0 ? statLines[statLines.length - 1] : "";
  const summary = statSummary
    ? `Pushed ${shortHash}: ${statSummary}`
    : `Pushed commit ${shortHash} to remote.`;

  return { commitHash, summary };
}
