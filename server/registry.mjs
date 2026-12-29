import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HEX_ID_PATTERN = /^[a-f0-9]{24}$/i;
const ALLOWED_URL_PROTOCOLS = new Set(["https:", "http:", "ssh:", "file:"]);

/**
 * Resolve the persistent plugin data directory.
 * Precedence: OVERLEAF_DATA_DIR -> expanded PLUGIN_DATA -> ~/.antigravity-overleaf
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDataDir(env = process.env) {
  const override = typeof env?.OVERLEAF_DATA_DIR === "string" ? env.OVERLEAF_DATA_DIR.trim() : "";
  if (override && override !== "${PLUGIN_DATA}" && override !== "${OVERLEAF_DATA_DIR}") {
    return path.resolve(override);
  }

  const pluginData = typeof env?.PLUGIN_DATA === "string" ? env.PLUGIN_DATA.trim() : "";
  if (pluginData && pluginData !== "${PLUGIN_DATA}") {
    return path.resolve(pluginData);
  }

  return path.join(os.homedir(), ".antigravity-overleaf");
}

/**
 * Normalize an Overleaf project URL, bare 24-hex project ID, or custom Git URL.
 * Overleaf token auth is strictly assigned only to https://git.overleaf.com.
 *
 * @param {string} urlOrId
 * @returns {{ gitUrl: string, projectId: string | null, hostname: string | null, defaultAuthMode: "overleaf-token" | "credential-helper" }}
 */
export function normalizeOverleafUrl(urlOrId) {
  if (typeof urlOrId !== "string") {
    throw new Error("Invalid Overleaf project URL or ID: expected a non-empty string.");
  }

  const trimmed = urlOrId.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error("Invalid Overleaf project URL or ID.");
  }

  if (HEX_ID_PATTERN.test(trimmed)) {
    const projectId = trimmed.toLowerCase();
    return {
      gitUrl: `https://git.overleaf.com/${projectId}`,
      projectId,
      hostname: "git.overleaf.com",
      defaultAuthMode: "overleaf-token",
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Overleaf project URL or ID: "${trimmed}".`);
  }

  if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol: "${parsed.protocol}".`);
  }

  if (
    (parsed.protocol === "https:" || parsed.protocol === "http:") &&
    (parsed.username || parsed.password)
  ) {
    throw new Error(
      `Embedded credentials are not allowed in "${parsed.protocol}" URLs. Use authMode "credential-helper" or a token environment variable instead.`,
    );
  }
  if (parsed.protocol === "ssh:" && parsed.password) {
    throw new Error(
      'Embedded passwords are not allowed in "ssh:" URLs. Use SSH keys or authMode "credential-helper" instead.',
    );
  }

  const hostname = parsed.hostname ? parsed.hostname.toLowerCase() : null;

  if (
    parsed.protocol === "https:" &&
    (hostname === "www.overleaf.com" || hostname === "overleaf.com")
  ) {
    const match = parsed.pathname.match(/^\/(?:project|git)\/([a-f0-9]{24})(?:\.git)?(?:\/|$)/i);
    if (match) {
      const projectId = match[1].toLowerCase();
      return {
        gitUrl: `https://git.overleaf.com/${projectId}`,
        projectId,
        hostname: "git.overleaf.com",
        defaultAuthMode: "overleaf-token",
      };
    }
  }

  if (parsed.protocol === "https:" && hostname === "git.overleaf.com") {
    const match = parsed.pathname.match(/^\/([^/]+?)(?:\.git)?\/?$/);
    const projectId = match ? match[1].toLowerCase() : null;
    if (!projectId) {
      throw new Error(`Invalid Overleaf Git URL (missing project ID): "${trimmed}".`);
    }
    return {
      gitUrl: `https://git.overleaf.com/${projectId}`,
      projectId,
      hostname: "git.overleaf.com",
      defaultAuthMode: "overleaf-token",
    };
  }

  const pathMatch = parsed.pathname.match(/\/(?:project|git)\/([^/?#]+?)(?:\.git)?\/?$/i);
  return {
    gitUrl: trimmed,
    projectId: pathMatch ? pathMatch[1] : null,
    hostname,
    defaultAuthMode: "credential-helper",
  };
}

/**
 * Validate a project alias against strict safe identifier rules.
 *
 * @param {string} alias
 * @returns {string}
 */
export function validateAlias(alias) {
  if (typeof alias !== "string" || !ALIAS_PATTERN.test(alias)) {
    throw new Error(
      `Invalid project alias "${String(alias)}". Aliases must match ^[a-z0-9][a-z0-9._-]{0,63}$.`,
    );
  }
  return alias;
}

function isWithinDir(baseDir, candidate) {
  return candidate === baseDir || candidate.startsWith(baseDir + path.sep);
}

function assertNoGitSegments(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel === ".") {
    return;
  }
  const segments = rel.split(path.sep);
  if (segments.some((seg) => seg.toLowerCase() === ".git")) {
    throw new Error("Access to .git internal paths is forbidden.");
  }
}

/**
 * Resolve a repository-relative path safely inside repoDir, blocking path traversal,
 * absolute paths, .git internals, and symlinks pointing outside repoDir (including dangling symlinks).
 *
 * @param {string} repoDir
 * @param {string} relPath
 * @returns {string}
 */
export function resolveSafeRepoPath(repoDir, relPath) {
  if (typeof repoDir !== "string" || !repoDir) {
    throw new Error("Invalid repository directory.");
  }
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0")) {
    throw new Error("Invalid relative path.");
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Absolute paths are not allowed outside repository: "${relPath}".`);
  }

  const realRepoDir = fs.realpathSync(repoDir);
  const lexicalTarget = path.resolve(realRepoDir, relPath);

  if (!isWithinDir(realRepoDir, lexicalTarget)) {
    throw new Error(`Path escapes repository root (path traversal blocked): "${relPath}".`);
  }
  assertNoGitSegments(realRepoDir, lexicalTarget);

  // Also check raw segments before normalization in case a path touches .git via ..
  const rawSegments = relPath.split(/[\\/]+/);
  if (rawSegments.some((seg) => seg.toLowerCase() === ".git")) {
    throw new Error("Access to .git internal paths is forbidden.");
  }

  // Walk upward using lstatSync to handle both non-existent destinations and dangling symlinks.
  let current = lexicalTarget;
  const missingSegments = [];
  let stat = null;

  while (true) {
    try {
      stat = fs.lstatSync(current);
      break;
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const parent = path.dirname(current);
        if (parent === current) {
          throw new Error(`Path cannot be resolved safely inside repository: "${relPath}".`);
        }
        missingSegments.push(path.basename(current));
        current = parent;
        continue;
      }
      throw err;
    }
  }

  let realCurrent;
  try {
    realCurrent = fs.realpathSync(current);
  } catch (err) {
    if (stat && stat.isSymbolicLink()) {
      throw new Error(`Broken symlink path cannot be resolved safely: "${relPath}".`);
    }
    throw err;
  }

  if (!isWithinDir(realRepoDir, realCurrent)) {
    throw new Error(`Symlink or path escapes repository root: "${relPath}".`);
  }
  assertNoGitSegments(realRepoDir, realCurrent);

  const resolved =
    missingSegments.length > 0
      ? path.join(realCurrent, ...missingSegments.reverse())
      : realCurrent;

  if (!isWithinDir(realRepoDir, resolved)) {
    throw new Error(`Resolved path escapes repository root: "${relPath}".`);
  }
  assertNoGitSegments(realRepoDir, resolved);

  return resolved;
}

/**
 * Load the project registry JSON from dataDir/projects.json.
 * Returns { projects: {} } when the file does not exist yet.
 *
 * @param {string} dataDir
 * @returns {{ projects: Record<string, object> }}
 */
export function loadRegistry(dataDir) {
  const registryPath = path.join(path.resolve(dataDir), "projects.json");
  let raw;
  try {
    raw = fs.readFileSync(registryPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { projects: {} };
    }
    throw err;
  }

  const parsed = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !parsed.projects ||
    typeof parsed.projects !== "object" ||
    Array.isArray(parsed.projects)
  ) {
    throw new Error(`Invalid projects.json format at "${registryPath}".`);
  }

  return parsed;
}

/**
 * Atomically write the project registry JSON to dataDir/projects.json.
 *
 * @param {string} dataDir
 * @param {{ projects: Record<string, object> }} registry
 */
export function saveRegistry(dataDir, registry) {
  if (
    !registry ||
    typeof registry !== "object" ||
    Array.isArray(registry) ||
    !registry.projects ||
    typeof registry.projects !== "object" ||
    Array.isArray(registry.projects)
  ) {
    throw new Error("Invalid registry object: expected { projects: { ... } }.");
  }

  const resolvedDataDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });

  const registryPath = path.join(resolvedDataDir, "projects.json");
  const tmpPath = path.join(
    resolvedDataDir,
    `projects.json.${process.pid}.${crypto.randomUUID()}.tmp`,
  );

  const payload = JSON.stringify(registry, null, 2) + "\n";
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, registryPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure during rollback.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure if temp file was not created.
    }
    throw err;
  }
}

/**
 * Retrieve a registered project entry by alias.
 *
 * @param {string} dataDir
 * @param {string} alias
 * @returns {object}
 */
export function getProject(dataDir, alias) {
  const validAlias = validateAlias(alias);
  const registry = loadRegistry(dataDir);
  if (!Object.prototype.hasOwnProperty.call(registry.projects, validAlias)) {
    throw new Error(`Project "${validAlias}" is not registered.`);
  }
  return registry.projects[validAlias];
}

/**
 * Compute the local repository directory path for a validated project alias.
 *
 * @param {string} dataDir
 * @param {string} alias
 * @returns {string}
 */
export function getRepoDir(dataDir, alias) {
  const validAlias = validateAlias(alias);
  return path.join(path.resolve(dataDir), "repos", validAlias);
}
