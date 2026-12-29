import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

import {
  resolveDataDir,
  normalizeOverleafUrl,
  validateAlias,
  resolveSafeRepoPath,
  loadRegistry,
  saveRegistry,
  getProject,
  getRepoDir,
} from "../registry.mjs";
import {
  ALLOWED_ASSET_EXTENSIONS,
  ASSET_SOFT_WARN_BYTES,
  ASSET_HARD_CAP_BYTES,
  resolveAuthForProject,
  redactSecrets,
  createAskpassScript,
  cloneProject,
  pullProject,
  getStatusAndDiff,
  stageAsset,
  discardChanges,
  commitAndPush,
} from "../git-client.mjs";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function configureGitUser(repoDir, name = "Test Author", email = "test@example.com") {
  git(repoDir, ["config", "user.name", name]);
  git(repoDir, ["config", "user.email", email]);
}

function setupBareRemote(tmpRoot) {
  const bareDir = path.join(tmpRoot, "remote.git");
  const seedDir = path.join(tmpRoot, "seed");
  fs.mkdirSync(bareDir, { recursive: true });
  git(bareDir, ["init", "--bare", "--initial-branch=main"]);
  git(tmpRoot, ["clone", "--", bareDir, seedDir]);
  configureGitUser(seedDir, "Seed Author", "seed@example.com");
  fs.writeFileSync(
    path.join(seedDir, "main.tex"),
    [
      "\\documentclass{article}",
      "\\begin{document}",
      "Line 1: Introduction paragraph.",
      "Line 2: Middle paragraph.",
      "Line 3: Conclusion paragraph.",
      "\\end{document}",
      "",
    ].join("\n"),
    "utf8",
  );
  git(seedDir, ["add", "main.tex"]);
  git(seedDir, ["commit", "-m", "Initial manuscript"]);
  git(seedDir, ["push", "-u", "origin", "main"]);
  return { bareDir, seedDir };
}

// Minimal 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

describe("registry helpers", () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "overleaf-reg-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("normalizes Overleaf project URLs, bare IDs, git URLs, and self-hosted URLs", () => {
    const id = "65f1a2b3c4d5e6f7a8b9c0d1";
    const fromWeb = normalizeOverleafUrl(`https://www.overleaf.com/project/${id}`);
    assert.deepEqual(fromWeb, {
      gitUrl: `https://git.overleaf.com/${id}`,
      projectId: id,
      hostname: "git.overleaf.com",
      defaultAuthMode: "overleaf-token",
    });

    const fromWebWithSlash = normalizeOverleafUrl(`https://www.overleaf.com/project/${id}/`);
    assert.equal(fromWebWithSlash.gitUrl, `https://git.overleaf.com/${id}`);
    assert.equal(fromWebWithSlash.defaultAuthMode, "overleaf-token");

    const fromBareId = normalizeOverleafUrl(id);
    assert.deepEqual(fromBareId, {
      gitUrl: `https://git.overleaf.com/${id}`,
      projectId: id,
      hostname: "git.overleaf.com",
      defaultAuthMode: "overleaf-token",
    });

    const fromGitUrl = normalizeOverleafUrl(`https://git.overleaf.com/${id}`);
    assert.equal(fromGitUrl.gitUrl, `https://git.overleaf.com/${id}`);
    assert.equal(fromGitUrl.projectId, id);
    assert.equal(fromGitUrl.hostname, "git.overleaf.com");
    assert.equal(fromGitUrl.defaultAuthMode, "overleaf-token");

    const fromSelfHosted = normalizeOverleafUrl("https://overleaf.uni.edu/git/abc");
    assert.equal(fromSelfHosted.gitUrl, "https://overleaf.uni.edu/git/abc");
    assert.equal(fromSelfHosted.hostname, "overleaf.uni.edu");
    assert.equal(fromSelfHosted.defaultAuthMode, "credential-helper");

    const fromLookalike = normalizeOverleafUrl(`https://git.overleaf.com.evil.example/${id}`);
    assert.equal(fromLookalike.defaultAuthMode, "credential-helper");
    assert.equal(fromLookalike.hostname, "git.overleaf.com.evil.example");

    const fromPlainHttp = normalizeOverleafUrl(`http://git.overleaf.com/${id}`);
    assert.equal(fromPlainHttp.defaultAuthMode, "credential-helper");

    assert.throws(() => normalizeOverleafUrl(""), /Invalid/i);
    assert.throws(() => normalizeOverleafUrl("-c core.sshCommand=evil"), /Invalid/i);
    assert.throws(() => normalizeOverleafUrl("javascript:alert(1)"), /Unsupported|Invalid/i);

    assert.throws(
      () => normalizeOverleafUrl("https://user:secret@overleaf.uni.edu/git/abc"),
      (err) => /embedded credentials/i.test(err.message) && !err.message.includes("secret"),
    );
    assert.throws(
      () => normalizeOverleafUrl("http://user:secret@overleaf.uni.edu/git/abc"),
      (err) => /embedded credentials/i.test(err.message) && !err.message.includes("secret"),
    );
    assert.throws(
      () => normalizeOverleafUrl(`https://user:secret@git.overleaf.com/${id}`),
      (err) => /embedded credentials/i.test(err.message) && !err.message.includes("secret"),
    );
    assert.throws(
      () => normalizeOverleafUrl("ssh://git:secret@overleaf.uni.edu/git/abc"),
      (err) => /embedded passwords/i.test(err.message) && !err.message.includes("secret"),
    );

    const fromSsh = normalizeOverleafUrl("ssh://git@overleaf.uni.edu/git/abc");
    assert.equal(fromSsh.gitUrl, "ssh://git@overleaf.uni.edu/git/abc");
    assert.equal(fromSsh.defaultAuthMode, "credential-helper");
  });

  it("resolves data directory with OVERLEAF_DATA_DIR, PLUGIN_DATA, and home fallback", () => {
    const customDir = path.join(tmpRoot, "custom-data");
    const pluginDir = path.join(tmpRoot, "plugin-data");

    assert.equal(
      resolveDataDir({ OVERLEAF_DATA_DIR: customDir, PLUGIN_DATA: pluginDir }),
      customDir,
    );
    assert.equal(
      resolveDataDir({ PLUGIN_DATA: pluginDir }),
      pluginDir,
    );
    assert.equal(
      resolveDataDir({ PLUGIN_DATA: "${PLUGIN_DATA}" }),
      path.join(os.homedir(), ".antigravity-overleaf"),
    );
    assert.equal(
      resolveDataDir({ OVERLEAF_DATA_DIR: "   ", PLUGIN_DATA: "${PLUGIN_DATA}" }),
      path.join(os.homedir(), ".antigravity-overleaf"),
    );
    assert.equal(
      resolveDataDir({}),
      path.join(os.homedir(), ".antigravity-overleaf"),
    );
  });

  it("validates aliases strictly", () => {
    assert.equal(validateAlias("my-paper_2026.v1"), "my-paper_2026.v1");
    assert.equal(validateAlias("a"), "a");
    assert.throws(() => validateAlias(""), /alias/i);
    assert.throws(() => validateAlias(".hidden"), /alias/i);
    assert.throws(() => validateAlias("../escape"), /alias/i);
    assert.throws(() => validateAlias("UpperCase"), /alias/i);
    assert.throws(() => validateAlias("has space"), /alias/i);
    assert.throws(() => validateAlias("a".repeat(65)), /alias/i);
  });

  it("loads, saves atomically, and retrieves registry entries and repo dir", () => {
    const dataDir = path.join(tmpRoot, "store");
    assert.deepEqual(loadRegistry(dataDir), { projects: {} });

    const entry = {
      alias: "thesis",
      projectId: "65f1a2b3c4d5e6f7a8b9c0d1",
      gitUrl: "https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1",
      mode: "read-only",
      authMode: "overleaf-token",
      tokenEnvVar: "OVERLEAF_GIT_TOKEN",
      aiColor: "blue",
      mainFile: "main.tex",
      addedAt: "2026-12-29T00:00:00.000Z",
    };

    saveRegistry(dataDir, { projects: { thesis: entry } });
    const loaded = loadRegistry(dataDir);
    assert.deepEqual(loaded, { projects: { thesis: entry } });
    assert.deepEqual(getProject(dataDir, "thesis"), entry);
    assert.equal(getRepoDir(dataDir, "thesis"), path.join(dataDir, "repos", "thesis"));
    assert.throws(() => getProject(dataDir, "missing"), /not registered/i);
    assert.throws(() => getRepoDir(dataDir, "../bad"), /alias/i);

    const files = fs.readdirSync(dataDir);
    assert.deepEqual(files, ["projects.json"]);
  });

  it("rejects path traversal, absolute paths, .git internals, and symlink escapes", () => {
    const repoDir = path.join(tmpRoot, "repo");
    const outsideDir = path.join(tmpRoot, "outside");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "sections"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const secretFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secretFile, "top secret", "utf8");
    fs.writeFileSync(path.join(repoDir, ".git", "config"), "[core]\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "main.tex"), "\\documentclass{article}\n", "utf8");

    fs.symlinkSync(secretFile, path.join(repoDir, "escape-file.txt"));
    fs.symlinkSync(outsideDir, path.join(repoDir, "escape-dir"));
    fs.symlinkSync(path.join(outsideDir, "does-not-exist.txt"), path.join(repoDir, "dangling-escape.txt"));
    fs.symlinkSync(path.join(repoDir, ".git", "config"), path.join(repoDir, "git-link"));

    const safeExisting = resolveSafeRepoPath(repoDir, "main.tex");
    assert.equal(safeExisting, path.join(fs.realpathSync(repoDir), "main.tex"));

    const safeNewNested = resolveSafeRepoPath(repoDir, "figures/new-dir/plot.png");
    assert.equal(safeNewNested, path.join(fs.realpathSync(repoDir), "figures", "new-dir", "plot.png"));

    assert.throws(() => resolveSafeRepoPath(repoDir, "../outside/secret.txt"), /escapes|traversal|outside/i);
    assert.throws(() => resolveSafeRepoPath(repoDir, "sections/../../outside/secret.txt"), /escapes|traversal|outside/i);
    assert.throws(() => resolveSafeRepoPath(repoDir, secretFile), /absolute|outside/i);
    assert.throws(() => resolveSafeRepoPath(repoDir, ".git/config"), /\.git/i);
    assert.throws(() => resolveSafeRepoPath(repoDir, ".GIT/config"), /\.git/i);
    assert.throws(() => resolveSafeRepoPath(repoDir, "escape-file.txt"), /escapes|symlink|outside/i);
    assert.throws(() => resolveSafeRepoPath(repoDir, "escape-dir/new.tex"), /escapes|symlink|outside/i);
    assert.throws(() => resolveSafeRepoPath(repoDir, "dangling-escape.txt"), /symlink|broken|outside/i);
    assert.throws(() => resolveSafeRepoPath(repoDir, "git-link"), /\.git/i);
    assert.throws(() => resolveSafeRepoPath(repoDir, "bad\0path.tex"), /null|invalid/i);
  });
});

describe("auth scoping and secret redaction", () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "overleaf-auth-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("scopes OVERLEAF_GIT_TOKEN strictly to https://git.overleaf.com and supports credentials.json fallback", () => {
    const overleafProject = {
      alias: "paper",
      gitUrl: "https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1",
      authMode: "overleaf-token",
      tokenEnvVar: "OVERLEAF_GIT_TOKEN",
    };
    const selfHostedProject = {
      alias: "uni",
      gitUrl: "https://overleaf.uni.edu/git/abc",
      authMode: "credential-helper",
      tokenEnvVar: "OVERLEAF_GIT_TOKEN",
    };
    const spoofedProject = {
      alias: "spoof",
      gitUrl: "https://git.overleaf.com.evil.example/65f1a2b3c4d5e6f7a8b9c0d1",
      authMode: "overleaf-token",
      tokenEnvVar: "OVERLEAF_GIT_TOKEN",
    };
    const insecureHttpProject = {
      alias: "http-ol",
      gitUrl: "http://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1",
      authMode: "overleaf-token",
      tokenEnvVar: "OVERLEAF_GIT_TOKEN",
    };

    const env = { OVERLEAF_GIT_TOKEN: "olp_super_secret_env_token" };
    assert.deepEqual(resolveAuthForProject(overleafProject, tmpRoot, env), {
      username: "git",
      token: "olp_super_secret_env_token",
    });
    assert.equal(resolveAuthForProject(selfHostedProject, tmpRoot, env), null);
    assert.equal(resolveAuthForProject(spoofedProject, tmpRoot, env), null);
    assert.equal(resolveAuthForProject(insecureHttpProject, tmpRoot, env), null);

    const customPortProject = {
      alias: "port-ol",
      gitUrl: "https://git.overleaf.com:8443/65f1a2b3c4d5e6f7a8b9c0d1",
      authMode: "overleaf-token",
      tokenEnvVar: "OVERLEAF_GIT_TOKEN",
    };
    const defaultPortProject = {
      alias: "port-443",
      gitUrl: "https://git.overleaf.com:443/65f1a2b3c4d5e6f7a8b9c0d1",
      authMode: "overleaf-token",
      tokenEnvVar: "OVERLEAF_GIT_TOKEN",
    };
    assert.equal(resolveAuthForProject(customPortProject, tmpRoot, env), null);
    assert.deepEqual(resolveAuthForProject(defaultPortProject, tmpRoot, env), {
      username: "git",
      token: "olp_super_secret_env_token",
    });

    // credentials.json (0600) fallback when env var is absent
    const credsPath = path.join(tmpRoot, "credentials.json");
    fs.writeFileSync(
      credsPath,
      JSON.stringify({ OVERLEAF_GIT_TOKEN: "olp_file_secret_token" }),
      { mode: 0o600 },
    );
    assert.deepEqual(resolveAuthForProject(overleafProject, tmpRoot, {}), {
      username: "git",
      token: "olp_file_secret_token",
    });
    assert.equal(resolveAuthForProject(selfHostedProject, tmpRoot, {}), null);

    // Custom tokenEnvVar must NOT fall back to credentials.json OVERLEAF_GIT_TOKEN
    const customEnvProject = {
      alias: "custom-env",
      gitUrl: "https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1",
      authMode: "overleaf-token",
      tokenEnvVar: "MY_PAPER_TOKEN",
    };
    assert.equal(resolveAuthForProject(customEnvProject, tmpRoot, {}), null);
    fs.writeFileSync(
      credsPath,
      JSON.stringify({
        OVERLEAF_GIT_TOKEN: "olp_file_secret_token",
        MY_PAPER_TOKEN: "olp_custom_file_token",
      }),
      { mode: 0o600 },
    );
    assert.deepEqual(resolveAuthForProject(customEnvProject, tmpRoot, {}), {
      username: "git",
      token: "olp_custom_file_token",
    });

    // Reject overly permissive credentials.json
    fs.chmodSync(credsPath, 0o644);
    assert.throws(() => resolveAuthForProject(overleafProject, tmpRoot, {}), /0600|permissions/i);
  });

  it("redacts literal and URL-encoded secret occurrences", () => {
    const token = "olp_abc/123+xyz=secret";
    const encoded = encodeURIComponent(token);
    const input = `fatal: auth failed for https://git:${token}@git.overleaf.com and ${encoded} and ${token}`;
    const output = redactSecrets(input, [token, "", null]);
    assert.equal(output.includes(token), false);
    assert.equal(output.includes(encoded), false);
    assert.equal(
      output,
      "fatal: auth failed for https://git:[REDACTED]@git.overleaf.com and [REDACTED] and [REDACTED]",
    );
  });

  it("exposes expected asset constants", () => {
    assert.deepEqual(
      [...ALLOWED_ASSET_EXTENSIONS].sort(),
      [".csv", ".eps", ".jpeg", ".jpg", ".pdf", ".png", ".svg", ".tikz"],
    );
    assert.equal(ASSET_SOFT_WARN_BYTES, 10 * 1024 * 1024);
    assert.equal(ASSET_HARD_CAP_BYTES, 50 * 1024 * 1024);
  });

  it("scopes ephemeral GIT_ASKPASS prompts strictly to the allowed HTTPS host", () => {
    const askpass = createAskpassScript();
    try {
      const mode = fs.statSync(askpass.scriptPath).mode & 0o777;
      assert.equal(mode, 0o700);
      const dirMode = fs.statSync(askpass.dir).mode & 0o777;
      assert.equal(dirMode, 0o700);

      const env = {
        ...process.env,
        OVERLEAF_ASKPASS_USER: "git",
        OVERLEAF_ASKPASS_TOKEN: "olp_host_scoped_token",
        OVERLEAF_ASKPASS_HOST: "git.overleaf.com",
      };

      const callAskpass = (prompt) =>
        execFileSync(askpass.scriptPath, [prompt], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });

      // Allowed exact host prompts
      assert.equal(callAskpass("Username for 'https://git.overleaf.com': "), "git\n");
      assert.equal(callAskpass("Password for 'https://git@git.overleaf.com': "), "olp_host_scoped_token\n");
      assert.equal(callAskpass("Password for 'https://git@git.overleaf.com:443': "), "olp_host_scoped_token\n");

      // Disallowed hosts, schemes, ports, userinfo spoofs, and path/query tricks
      const rejectedPrompts = [
        "Password for 'https://git.overleaf.com.evil.com': ",
        "Password for 'https://git.overleaf.com@evil.com': ",
        "Password for 'https://evil.com/git.overleaf.com': ",
        "Password for 'https://evil.com?next=git.overleaf.com': ",
        "Password for 'https://git.overleaf.com:8443': ",
        "Password for 'http://git.overleaf.com': ",
        "Username for 'https://evil.com': ",
        "Password for 'https://git.overleaf.com",
        "Enter passphrase:",
      ];
      for (const prompt of rejectedPrompts) {
        assert.throws(
          () => callAskpass(prompt),
          (err) => {
            assert.equal(err.status, 1);
            assert.equal((err.stdout || "").includes("olp_host_scoped_token"), false);
            return true;
          },
          `expected askpass to reject prompt: ${prompt}`,
        );
      }

      // Empty OVERLEAF_ASKPASS_HOST must exit 1
      assert.throws(
        () =>
          execFileSync(askpass.scriptPath, ["Password for 'https://git.overleaf.com': "], {
            env: { ...env, OVERLEAF_ASKPASS_HOST: "" },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }),
        (err) => err.status === 1 && !(err.stdout || "").includes("olp_host_scoped_token"),
      );
    } finally {
      fs.rmSync(askpass.dir, { recursive: true, force: true });
    }
  });
});

describe("git client operations", () => {
  let tmpRoot;
  let bareDir;
  let seedDir;
  let workDir;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "overleaf-git-test-"));
    ({ bareDir, seedDir } = setupBareRemote(tmpRoot));
    workDir = path.join(tmpRoot, "work");
    await cloneProject(bareDir, workDir, null);
    configureGitUser(workDir, "Local Author", "local@example.com");
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("stages binary PNG asset, validates extension and size caps, surfaces size, and discards untracked plot", async () => {
    const srcPng = path.join(tmpRoot, "plot.png");
    const srcExe = path.join(tmpRoot, "bad.exe");
    const srcLargeWarn = path.join(tmpRoot, "large.png");
    const srcTooBig = path.join(tmpRoot, "huge.png");

    fs.writeFileSync(srcPng, TINY_PNG);
    fs.writeFileSync(srcExe, "not a plot");
    fs.writeFileSync(srcLargeWarn, "");
    fs.truncateSync(srcLargeWarn, 11 * 1024 * 1024);
    fs.writeFileSync(srcTooBig, "");
    fs.truncateSync(srcTooBig, 51 * 1024 * 1024);

    // Rejects disallowed extension
    await assert.rejects(
      () => stageAsset(workDir, srcExe, "figures/bad.exe"),
      /extension|not allowed/i,
    );
    await assert.rejects(
      () => stageAsset(workDir, srcExe, "figures/disguised.png"),
      /extension|not allowed/i,
    );

    // Rejects >50 MB hard cap
    await assert.rejects(
      () => stageAsset(workDir, srcTooBig, "figures/huge.png"),
      /50\s*MB|hard cap|exceeds/i,
    );

    // Soft warning >10 MB
    const warnResult = await stageAsset(workDir, srcLargeWarn, "figures/large.png");
    assert.equal(warnResult.destRelPath, "figures/large.png");
    assert.equal(warnResult.sizeBytes, 11 * 1024 * 1024);
    assert.ok(warnResult.warning && /10\s*MB|large/i.test(warnResult.warning));
    await discardChanges(workDir, "figures/large.png");
    assert.equal(fs.existsSync(path.join(workDir, "figures/large.png")), false);

    // Stages valid PNG
    const okResult = await stageAsset(workDir, srcPng, "figures/plot.png");
    assert.equal(okResult.destRelPath, "figures/plot.png");
    assert.equal(okResult.sizeBytes, TINY_PNG.length);
    assert.equal(okResult.warning, null);

    const status = await getStatusAndDiff(workDir);
    assert.equal(status.dirty, true);
    assert.ok(status.untrackedFiles.includes("figures/plot.png"));
    const asset = status.binaryAssets.find((item) => item.path === "figures/plot.png");
    assert.ok(asset, "expected figures/plot.png in binaryAssets");
    assert.equal(asset.sizeBytes, TINY_PNG.length);

    // Also modify tracked main.tex and verify full discard removes untracked plot + reverts tracked file
    const originalTex = fs.readFileSync(path.join(workDir, "main.tex"), "utf8");
    fs.writeFileSync(path.join(workDir, "main.tex"), originalTex + "% temp line\n", "utf8");

    const discarded = await discardChanges(workDir);
    assert.ok(discarded.reverted.includes("figures/plot.png"));
    assert.ok(discarded.reverted.includes("main.tex"));
    assert.equal(fs.existsSync(path.join(workDir, "figures/plot.png")), false);
    assert.equal(fs.readFileSync(path.join(workDir, "main.tex"), "utf8"), originalTex);

    const cleanStatus = await getStatusAndDiff(workDir);
    assert.equal(cleanStatus.dirty, false);
    assert.equal(cleanStatus.binaryAssets.length, 0);
    assert.equal(cleanStatus.untrackedFiles.length, 0);
  });

  it("commits and pushes cleanly when up to date with remote", async () => {
    const texPath = path.join(workDir, "main.tex");
    const updated = fs
      .readFileSync(texPath, "utf8")
      .replace("Line 2: Middle paragraph.", "Line 2: Updated middle paragraph.");
    fs.writeFileSync(texPath, updated, "utf8");

    const status = await getStatusAndDiff(workDir);
    assert.equal(status.dirty, true);
    assert.match(status.textDiff, /Updated middle paragraph/);

    const pushed = await commitAndPush(workDir, null, "Update middle paragraph");
    assert.match(pushed.commitHash, /^[a-f0-9]{7,40}$/);
    assert.ok(pushed.summary.length > 0);

    git(seedDir, ["pull", "--ff-only"]);
    assert.match(
      fs.readFileSync(path.join(seedDir, "main.tex"), "utf8"),
      /Updated middle paragraph/,
    );
  });

  it("refuses push on remote drift and reconciles non-conflicting edits via stash_and_pull", async () => {
    // Collaborator edits Line 1 and pushes to bare remote
    const seedTex = path.join(seedDir, "main.tex");
    fs.writeFileSync(
      seedTex,
      fs
        .readFileSync(seedTex, "utf8")
        .replace("Line 1: Introduction paragraph.", "Line 1: Remote collaborator intro."),
      "utf8",
    );
    git(seedDir, ["add", "main.tex"]);
    git(seedDir, ["commit", "-m", "Remote intro edit"]);
    git(seedDir, ["push"]);

    // Local edits Line 3 and stages it
    const localTex = path.join(workDir, "main.tex");
    fs.writeFileSync(
      localTex,
      fs
        .readFileSync(localTex, "utf8")
        .replace("Line 3: Conclusion paragraph.", "Line 3: Local edited conclusion."),
      "utf8",
    );
    git(workDir, ["add", "main.tex"]);

    // commitAndPush must reject remote drift without force-pushing
    await assert.rejects(
      () => commitAndPush(workDir, null, "Local conclusion edit"),
      /drift|behind|pull/i,
    );

    // Remote commit must remain intact
    const remoteHead = git(seedDir, ["rev-parse", "HEAD"]);
    const bareHead = git(bareDir, ["rev-parse", "refs/heads/main"]);
    assert.equal(bareHead, remoteHead);

    // pullProject("abort") must return dirty_aborted
    const aborted = await pullProject(workDir, null, "abort");
    assert.equal(aborted.status, "dirty_aborted");
    assert.equal(aborted.behind, 1);

    // pullProject("stash_and_pull") cleanly reconciles both edits
    const reconciled = await pullProject(workDir, null, "stash_and_pull");
    assert.equal(reconciled.status, "reconciled");
    assert.equal(reconciled.behind, 0);

    const mergedText = fs.readFileSync(localTex, "utf8");
    assert.match(mergedText, /Remote collaborator intro/);
    assert.match(mergedText, /Local edited conclusion/);

    // Subsequent push succeeds cleanly
    const pushAfter = await commitAndPush(workDir, null, "Apply reconciled conclusion");
    assert.match(pushAfter.commitHash, /^[a-f0-9]{7,40}$/);
  });

  it("returns structured conflict details when stash_and_pull encounters same-line conflict", async () => {
    const seedTex = path.join(seedDir, "main.tex");
    fs.writeFileSync(
      seedTex,
      fs
        .readFileSync(seedTex, "utf8")
        .replace("Line 2: Middle paragraph.", "Line 2: Remote conflicting line."),
      "utf8",
    );
    git(seedDir, ["add", "main.tex"]);
    git(seedDir, ["commit", "-m", "Remote conflict edit"]);
    git(seedDir, ["push"]);

    const localTex = path.join(workDir, "main.tex");
    fs.writeFileSync(
      localTex,
      fs
        .readFileSync(localTex, "utf8")
        .replace("Line 2: Middle paragraph.", "Line 2: Local conflicting line."),
      "utf8",
    );
    git(workDir, ["add", "main.tex"]);

    const result = await pullProject(workDir, null, "stash_and_pull");
    assert.equal(result.status, "conflict");
    assert.ok(Array.isArray(result.conflictedFiles));
    assert.ok(result.conflictedFiles.includes("main.tex"));
    assert.ok(Array.isArray(result.conflictDetails));
    const detail = result.conflictDetails.find((item) => item.file === "main.tex");
    assert.ok(detail);
    assert.match(detail.excerpt, /<<<<<<</);

    // Local work is preserved in working tree conflict markers and stash
    const conflictFile = fs.readFileSync(localTex, "utf8");
    assert.match(conflictFile, /Local conflicting line/);
    assert.match(conflictFile, /Remote conflicting line/);
    const stashList = git(workDir, ["stash", "list"]);
    assert.ok(stashList.length > 0, "expected stash entry to be preserved on conflict");

    // commitAndPush must refuse to commit or push unresolved conflict markers even when behind === 0
    await assert.rejects(
      () => commitAndPush(workDir, null, "Accidentally push conflict markers"),
      /conflict/i,
    );
    const bareMainContent = git(bareDir, ["show", "refs/heads/main:main.tex"]);
    assert.equal(bareMainContent.includes("<<<<<<<"), false);
    assert.equal(bareMainContent.includes("Local conflicting line"), false);
    // Conflict markers remain untouched locally for the user to resolve
    assert.match(fs.readFileSync(localTex, "utf8"), /<<<<<<</);
  });

  it("preserves HEAD-tracked file when discarding AA conflict (scoped and full-repo)", async () => {
    // Both remote and local independently add shared.tex
    fs.writeFileSync(path.join(seedDir, "shared.tex"), "Remote version\n", "utf8");
    git(seedDir, ["add", "shared.tex"]);
    git(seedDir, ["commit", "-m", "Add remote shared.tex"]);
    git(seedDir, ["push"]);

    const localShared = path.join(workDir, "shared.tex");
    fs.writeFileSync(localShared, "Local version\n", "utf8");
    git(workDir, ["add", "shared.tex"]);
    git(workDir, ["commit", "-m", "Add local shared.tex"]);

    // Scoped discard on AA conflict
    const conflictScoped = await pullProject(workDir, null);
    assert.equal(conflictScoped.status, "conflict");
    assert.match(git(workDir, ["status", "--porcelain=v1"]), /^AA shared\.tex$/m);

    await discardChanges(workDir, "shared.tex");
    assert.equal(fs.existsSync(localShared), true);
    assert.equal(fs.readFileSync(localShared, "utf8"), "Local version\n");
    assert.equal((await getStatusAndDiff(workDir, "shared.tex")).dirty, false);

    // Abort unfinished merge, re-trigger AA conflict, and test full-repo discard
    git(workDir, ["merge", "--abort"]);
    const conflictFull = await pullProject(workDir, null);
    assert.equal(conflictFull.status, "conflict");
    assert.match(git(workDir, ["status", "--porcelain=v1"]), /^AA shared\.tex$/m);

    await discardChanges(workDir);
    assert.equal(fs.existsSync(localShared), true);
    assert.equal(fs.readFileSync(localShared, "utf8"), "Local version\n");
    assert.equal((await getStatusAndDiff(workDir)).dirty, false);
  });

  it("runs authenticated runGit path with ephemeral GIT_ASKPASS and cleans up temp dir", async () => {
    const token = "olp_ephemeral_test_token_987";
    const beforeDirs = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("overleaf-askpass-")),
    );

    const res = await pullProject(workDir, { username: "git", token });
    assert.equal(res.status, "up_to_date");

    const afterDirs = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("overleaf-askpass-") && !beforeDirs.has(name));
    assert.deepEqual(afterDirs, []);

    const gitConfig = fs.readFileSync(path.join(workDir, ".git", "config"), "utf8");
    assert.equal(gitConfig.includes(token), false);
    assert.equal(gitConfig.includes("followRedirects"), false);
  });

  it("reports up_to_date and pulled statuses cleanly on clean repo", async () => {
    const upToDate = await pullProject(workDir, null);
    assert.equal(upToDate.status, "up_to_date");
    assert.equal(upToDate.ahead, 0);
    assert.equal(upToDate.behind, 0);

    const seedTex = path.join(seedDir, "main.tex");
    fs.writeFileSync(seedTex, fs.readFileSync(seedTex, "utf8") + "% remote note\n", "utf8");
    git(seedDir, ["add", "main.tex"]);
    git(seedDir, ["commit", "-m", "Add remote note"]);
    git(seedDir, ["push"]);

    const pulled = await pullProject(workDir, null);
    assert.equal(pulled.status, "pulled");
    assert.equal(pulled.behind, 0);
    assert.match(pulled.message, /Pulled 1 commit/);
    assert.match(fs.readFileSync(path.join(workDir, "main.tex"), "utf8"), /% remote note/);
  });

  it("strips custom tokenEnvVar from child git env and redacts raw and trimmed values on error", async () => {
    const customVar = "CUSTOM_OL_TEST_TOKEN";
    const trimmedSecret = "olp_custom_stripped_secret_42";
    const paddedSecret = `  ${trimmedSecret}  `;
    const prevValue = process.env[customVar];
    process.env[customVar] = paddedSecret;

    try {
      const markerPath = path.join(tmpRoot, "hook-env-status.txt");
      const hookPath = path.join(bareDir, "hooks", "pre-receive");
      fs.writeFileSync(
        hookPath,
        [
          "#!/bin/sh",
          `if [ -n "\${${customVar}+x}" ]; then`,
          `  echo "LEAKED" > "${markerPath}"`,
          "else",
          `  echo "STRIPPED" > "${markerPath}"`,
          "fi",
          `echo "remote echoed ${trimmedSecret}" >&2`,
          "exit 1",
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o755 },
      );

      // 1. cloneProject redacts custom tokenEnvVar in error output
      await assert.rejects(
        () =>
          cloneProject(
            `file:///nonexistent/${trimmedSecret}`,
            path.join(tmpRoot, "bad-clone"),
            null,
            { tokenEnvVar: customVar },
          ),
        (err) => !err.message.includes(trimmedSecret) && err.message.includes("[REDACTED]"),
      );

      // 2. commitAndPush strips custom tokenEnvVar from subprocess env AND redacts stderr
      const texPath = path.join(workDir, "main.tex");
      fs.writeFileSync(texPath, fs.readFileSync(texPath, "utf8") + "% custom token test\n", "utf8");
      await assert.rejects(
        () =>
          commitAndPush(workDir, null, "Test hook env stripping", {
            tokenEnvVar: customVar,
          }),
        (err) => !err.message.includes(trimmedSecret) && err.message.includes("[REDACTED]"),
      );

      assert.equal(fs.readFileSync(markerPath, "utf8").trim(), "STRIPPED");
    } finally {
      if (prevValue === undefined) {
        delete process.env[customVar];
      } else {
        process.env[customVar] = prevValue;
      }
    }
  });

  it("returns binary placeholder excerpt for conflicting binary PNG files", async () => {
    const remotePng = Buffer.concat([TINY_PNG, Buffer.from([0x00, 0x01, 0x02, 0x03])]);
    const localPng = Buffer.concat([TINY_PNG, Buffer.from([0x00, 0x09, 0x08, 0x07])]);

    fs.mkdirSync(path.join(seedDir, "figures"), { recursive: true });
    fs.writeFileSync(path.join(seedDir, "figures", "plot.png"), remotePng);
    git(seedDir, ["add", "figures/plot.png"]);
    git(seedDir, ["commit", "-m", "Add remote plot.png"]);
    git(seedDir, ["push"]);

    fs.mkdirSync(path.join(workDir, "figures"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "figures", "plot.png"), localPng);
    git(workDir, ["add", "figures/plot.png"]);
    git(workDir, ["commit", "-m", "Add local plot.png"]);

    const res = await pullProject(workDir, null);
    assert.equal(res.status, "conflict");
    assert.ok(res.conflictedFiles.includes("figures/plot.png"));
    const detail = res.conflictDetails.find((item) => item.file === "figures/plot.png");
    assert.ok(detail);
    assert.equal(detail.excerpt, "(binary or unreadable conflicted file)");
  });

  it("returns status conflict and preserves stash on untracked file collision during stash_and_pull", async () => {
    const remotePng = Buffer.concat([TINY_PNG, Buffer.from([0x00, 0xaa, 0xbb])]);
    const localPng = Buffer.concat([TINY_PNG, Buffer.from([0x00, 0xcc, 0xdd])]);

    fs.mkdirSync(path.join(seedDir, "figures"), { recursive: true });
    fs.writeFileSync(path.join(seedDir, "figures", "collision.png"), remotePng);
    git(seedDir, ["add", "figures/collision.png"]);
    git(seedDir, ["commit", "-m", "Add remote collision.png"]);
    git(seedDir, ["push"]);

    fs.mkdirSync(path.join(workDir, "figures"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "figures", "collision.png"), localPng);

    const res = await pullProject(workDir, null, "stash_and_pull");
    assert.equal(res.status, "conflict");
    assert.ok(res.conflictedFiles.includes("figures/collision.png"));
    assert.ok(res.conflictDetails.some((item) => item.file === "figures/collision.png"));
    assert.match(res.message, /stash entry was preserved/i);

    const stashList = git(workDir, ["stash", "list"]);
    assert.ok(stashList.length > 0, "expected stash entry to be preserved on untracked collision");
  });
});
