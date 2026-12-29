import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "index.mjs");

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

const EXPECTED_TOOLS = [
  "overleaf_list_projects",
  "overleaf_add_project",
  "overleaf_remove_project",
  "overleaf_set_mode",
  "overleaf_pull",
  "overleaf_list_files",
  "overleaf_read_file",
  "overleaf_get_structure",
  "overleaf_diff",
  "overleaf_edit_file",
  "overleaf_write_file",
  "overleaf_upload_asset",
  "overleaf_discard_changes",
  "overleaf_manage_ai_edits",
  "overleaf_push",
];

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function createFixtureBareRepo(tmpRoot) {
  const bareDir = path.join(tmpRoot, "remote.git");
  const seedDir = path.join(tmpRoot, "seed");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(path.join(seedDir, "sections"), { recursive: true });

  git(["init", "--bare", "-b", "main"], bareDir);
  git(["init", "-b", "main"], seedDir);
  git(["config", "user.name", "Test Author"], seedDir);
  git(["config", "user.email", "author@example.com"], seedDir);

  const mainTex = [
    "\\documentclass{article}",
    "\\usepackage{graphicx}",
    "\\graphicspath{{figs/}}",
    "\\title{Sample Paper}",
    "\\begin{document}",
    "\\maketitle",
    "\\section{Overview}",
    "Paper overview paragraph.",
    "\\input{sections/intro}",
    "\\bibliography{refs}",
    "\\end{document}",
    "",
  ].join("\n");

  const introTex = [
    "\\section{Introduction}",
    "This is the original introduction sentence.",
    "Second sentence stays unchanged.",
    "",
  ].join("\n");

  const refsBib = [
    "@article{smith2025,",
    "  title={Example},",
    "  author={Smith, Jane},",
    "  year={2025}",
    "}",
    "",
  ].join("\n");

  fs.writeFileSync(path.join(seedDir, "main.tex"), mainTex, "utf8");
  fs.writeFileSync(path.join(seedDir, "sections", "intro.tex"), introTex, "utf8");
  fs.writeFileSync(path.join(seedDir, "refs.bib"), refsBib, "utf8");

  git(["add", "."], seedDir);
  git(["commit", "-m", "Initial manuscript"], seedDir);
  git(["remote", "add", "origin", bareDir], seedDir);
  git(["push", "-u", "origin", "main"], seedDir);

  return {
    bareDir,
    bareUrl: `file://${bareDir}`,
    mainTex,
    introTex,
  };
}

class McpTestClient {
  constructor(env = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.invalidStdoutLines = [];

    this.proc = spawn(process.execPath, [SERVER_PATH], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "MCP Tester",
        GIT_AUTHOR_EMAIL: "mcp@example.com",
        GIT_COMMITTER_NAME: "MCP Tester",
        GIT_COMMITTER_EMAIL: "mcp@example.com",
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.invalidStdoutLines.push(line);
        return;
      }
      if (msg && Object.prototype.hasOwnProperty.call(msg, "id") && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    });

    this.exitPromise = new Promise((resolve) => {
      this.proc.on("exit", (code, signal) => {
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(
            new Error(
              `Server exited prematurely (code=${code}, signal=${signal}). stderr=${this.stderr}`,
            ),
          );
        }
        this.pending.clear();
        resolve({ code, signal });
      });
    });
  }

  request(method, params = undefined, timeoutMs = 10000) {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) {
      payload.params = params;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for response to ${method} (id=${id}). stderr=${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  notify(method, params = undefined) {
    const payload = { jsonrpc: "2.0", method };
    if (params !== undefined) {
      payload.params = params;
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  async callTool(name, args = {}) {
    const resp = await this.request("tools/call", { name, arguments: args });
    assert.equal(resp.error, undefined, `Unexpected JSON-RPC error for ${name}: ${JSON.stringify(resp.error)}`);
    const result = resp.result;
    assert.ok(Array.isArray(result.content) && result.content.length > 0, `Expected content array for ${name}`);
    assert.equal(result.content[0].type, "text");
    let data = null;
    try {
      data = JSON.parse(result.content[0].text);
    } catch {
      data = result.content[0].text;
    }
    return { isError: Boolean(result.isError), data, rawText: result.content[0].text };
  }

  async close() {
    this.rl.close();
    if (!this.proc.stdin.destroyed) {
      this.proc.stdin.end();
    }
    await this.exitPromise;
    assert.deepEqual(
      this.invalidStdoutLines,
      [],
      `Non-JSON-RPC output detected on stdout: ${this.invalidStdoutLines.join(" | ")}`,
    );
  }
}

describe("overleaf-git MCP stdio server", () => {
  let tmpRoot;
  let dataDir;
  let fixture;
  let plotPath;
  let client;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "overleaf-mcp-test-"));
    dataDir = path.join(tmpRoot, "data");
    fixture = createFixtureBareRepo(tmpRoot);
    plotPath = path.join(tmpRoot, "loss_curve.png");
    fs.writeFileSync(plotPath, TINY_PNG);
    client = new McpTestClient({ OVERLEAF_DATA_DIR: dataDir });
  });

  afterEach(async () => {
    if (client) {
      await client.close();
      client = null;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("handles initialize, notifications/initialized, ping, unknown method, and tools/list", async () => {
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.jsonrpc, "2.0");
    assert.equal(init.error, undefined);
    assert.ok(typeof init.result.protocolVersion === "string" && init.result.protocolVersion.length > 0);
    assert.deepEqual(init.result.serverInfo, { name: "overleaf-git", version: "0.1.0" });
    assert.deepEqual(init.result.capabilities, { tools: {} });

    client.notify("notifications/initialized");

    const ping = await client.request("ping");
    assert.deepEqual(ping.result, {});

    const unknown = await client.request("nonexistent/method");
    assert.equal(unknown.error.code, -32601);

    const listResp = await client.request("tools/list");
    assert.equal(listResp.error, undefined);
    const tools = listResp.result.tools;
    assert.equal(tools.length, 15);

    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...EXPECTED_TOOLS].sort());

    for (const tool of tools) {
      assert.ok(tool.name.startsWith("overleaf_"), `Tool name must start with overleaf_: ${tool.name}`);
      assert.ok(typeof tool.description === "string" && tool.description.length > 0);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(typeof tool.inputSchema.properties, "object");
      assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", `Missing readOnlyHint on ${tool.name}`);
      assert.equal(typeof tool.annotations?.destructiveHint, "boolean", `Missing destructiveHint on ${tool.name}`);
      assert.equal(typeof tool.annotations?.idempotentHint, "boolean", `Missing idempotentHint on ${tool.name}`);
      assert.equal(typeof tool.annotations?.openWorldHint, "boolean", `Missing openWorldHint on ${tool.name}`);
    }

    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.equal(byName.get("overleaf_list_projects").annotations.readOnlyHint, true);
    assert.equal(byName.get("overleaf_add_project").annotations.openWorldHint, true);
    assert.equal(byName.get("overleaf_remove_project").annotations.destructiveHint, true);
    assert.equal(byName.get("overleaf_set_mode").annotations.idempotentHint, true);
    assert.equal(byName.get("overleaf_pull").annotations.openWorldHint, true);
    assert.equal(byName.get("overleaf_list_files").annotations.readOnlyHint, true);
    assert.equal(byName.get("overleaf_read_file").annotations.readOnlyHint, true);
    assert.equal(byName.get("overleaf_get_structure").annotations.readOnlyHint, true);
    assert.equal(byName.get("overleaf_diff").annotations.readOnlyHint, true);
    assert.equal(byName.get("overleaf_discard_changes").annotations.destructiveHint, true);
    assert.equal(byName.get("overleaf_push").annotations.destructiveHint, true);
    assert.equal(byName.get("overleaf_push").annotations.openWorldHint, true);
  });

  it("enforces read-only-by-default and persists read-write mode across server restarts", async () => {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const added = await client.callTool("overleaf_add_project", {
      alias: "paper1",
      urlOrId: fixture.bareUrl,
    });
    assert.equal(added.isError, false, added.rawText);
    assert.equal(added.data.mode, "read-only");

    const listed = await client.callTool("overleaf_list_projects");
    assert.equal(listed.isError, false);
    assert.equal(listed.data.projects.length, 1);
    assert.equal(listed.data.projects[0].alias, "paper1");
    assert.equal(listed.data.projects[0].mode, "read-only");

    const files = await client.callTool("overleaf_list_files", { alias: "paper1" });
    assert.equal(files.isError, false);
    assert.deepEqual(files.data.files, ["main.tex", "refs.bib", "sections/intro.tex"]);

    const read = await client.callTool("overleaf_read_file", {
      alias: "paper1",
      path: "sections/intro.tex",
    });
    assert.equal(read.isError, false);
    assert.match(read.data.content, /original introduction sentence/);

    const sliced = await client.callTool("overleaf_read_file", {
      alias: "paper1",
      path: "sections/intro.tex",
      startLine: 2,
      endLine: 2,
    });
    assert.equal(sliced.isError, false);
    assert.equal(sliced.data.content, "This is the original introduction sentence.");

    const structure = await client.callTool("overleaf_get_structure", { alias: "paper1" });
    assert.equal(structure.isError, false);
    assert.equal(structure.data.mainFile, "main.tex");
    assert.equal(structure.data.figuresDir, "figs");
    assert.ok(structure.data.sections.some((s) => s.title === "Introduction"));
    assert.ok(structure.data.includes.some((i) => i.target === "sections/intro.tex"));
    assert.deepEqual(structure.data.bibFiles, ["refs.bib"]);

    const listAi = await client.callTool("overleaf_manage_ai_edits", {
      alias: "paper1",
      action: "list",
    });
    assert.equal(listAi.isError, false);
    assert.equal(listAi.data.count, 0);

    // Every mutating tool must fail while read-only.
    const editRo = await client.callTool("overleaf_edit_file", {
      alias: "paper1",
      path: "sections/intro.tex",
      oldText: "original",
      newText: "updated",
    });
    assert.equal(editRo.isError, true);
    assert.match(editRo.rawText, /read-only/i);

    const writeRo = await client.callTool("overleaf_write_file", {
      alias: "paper1",
      path: "notes.tex",
      content: "hello",
    });
    assert.equal(writeRo.isError, true);

    const uploadRo = await client.callTool("overleaf_upload_asset", {
      alias: "paper1",
      sourceLocalPath: plotPath,
    });
    assert.equal(uploadRo.isError, true);

    const discardRo = await client.callTool("overleaf_discard_changes", {
      alias: "paper1",
    });
    assert.equal(discardRo.isError, true);

    const acceptRo = await client.callTool("overleaf_manage_ai_edits", {
      alias: "paper1",
      action: "accept",
    });
    assert.equal(acceptRo.isError, true);

    const toggleRo = await client.callTool("overleaf_manage_ai_edits", {
      alias: "paper1",
      action: "toggle_visibility",
      visible: false,
    });
    assert.equal(toggleRo.isError, true);

    const pushRo = await client.callTool("overleaf_push", {
      alias: "paper1",
      commitMessage: "Blocked push",
      approvedByUser: true,
    });
    assert.equal(pushRo.isError, true);

    // Unlock read-write and restart server to confirm persistence.
    const unlocked = await client.callTool("overleaf_set_mode", {
      alias: "paper1",
      mode: "read-write",
    });
    assert.equal(unlocked.isError, false);
    assert.equal(unlocked.data.mode, "read-write");

    await client.close();
    client = new McpTestClient({ OVERLEAF_DATA_DIR: dataDir });
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const listedAfter = await client.callTool("overleaf_list_projects");
    assert.equal(listedAfter.isError, false);
    assert.equal(listedAfter.data.projects[0].mode, "read-write");

    const writeRw = await client.callTool("overleaf_write_file", {
      alias: "paper1",
      path: "sections/appendix.tex",
      content: "\\section{Appendix}\nDetails.\n",
    });
    assert.equal(writeRw.isError, false, writeRw.rawText);

    const removed = await client.callTool("overleaf_remove_project", {
      alias: "paper1",
      deleteLocalClone: true,
    });
    assert.equal(removed.isError, false);
    const listedEmpty = await client.callTool("overleaf_list_projects");
    assert.equal(listedEmpty.data.projects.length, 0);
  });

  it("supports AI color edit linting, auto-preamble, asset upload, approval-gated push, and AI edit management", async () => {
    await client.request("initialize", { protocolVersion: "2024-11-05" });
    await client.callTool("overleaf_add_project", { alias: "paper", urlOrId: fixture.bareUrl });
    await client.callTool("overleaf_set_mode", { alias: "paper", mode: "read-write" });

    const repoDir = path.join(dataDir, "repos", "paper");
    const mainPath = path.join(repoDir, "main.tex");
    const introPath = path.join(repoDir, "sections", "intro.tex");

    // Invalid structural \aiedit must fail BEFORE writing target file or main.tex preamble.
    const badEdit = await client.callTool("overleaf_edit_file", {
      alias: "paper",
      path: "sections/intro.tex",
      oldText: "This is the original introduction sentence.",
      newText: "\\aiedit{\\section{Bad}}",
      colorEdits: true,
    });
    assert.equal(badEdit.isError, true);
    assert.equal(fs.readFileSync(introPath, "utf8"), fixture.introTex);
    assert.equal(fs.readFileSync(mainPath, "utf8"), fixture.mainTex);

    // Valid colored edit with autoWrapPlainProse on a LaTeX math sentence ($x$ must not trigger replace tokens).
    const goodEdit = await client.callTool("overleaf_edit_file", {
      alias: "paper",
      path: "sections/intro.tex",
      oldText: "This is the original introduction sentence.",
      newText: "This is the revised introduction sentence with $x = 1$.",
      colorEdits: true,
      color: "teal",
      autoWrapPlainProse: true,
    });
    assert.equal(goodEdit.isError, false, goodEdit.rawText);
    assert.equal(goodEdit.data.preambleUpdated, true);
    assert.equal(goodEdit.data.mainFile, "main.tex");
    assert.equal(goodEdit.data.colorHex, "0F766E");
    assert.match(goodEdit.data.diff.textDiff, /\\usepackage\{xcolor\}/);
    assert.match(goodEdit.data.diff.textDiff, /\\aiedit\{This is the revised introduction sentence with \$x = 1\$\.\}/);

    const updatedMain = fs.readFileSync(mainPath, "utf8");
    assert.match(updatedMain, />>> antigravity-overleaf-ai-color/);
    assert.match(updatedMain, /\\usepackage\{xcolor\}/);
    assert.match(updatedMain, /\\definecolor\{aieditcolor\}\{HTML\}\{0F766E\}/);

    const updatedIntro = fs.readFileSync(introPath, "utf8");
    assert.match(updatedIntro, /\\aiedit\{This is the revised introduction sentence with \$x = 1\$\.\}/);

    // Upload PNG plot without destPath -> auto-detects figs/ from \graphicspath.
    const uploaded = await client.callTool("overleaf_upload_asset", {
      alias: "paper",
      sourceLocalPath: plotPath,
    });
    assert.equal(uploaded.isError, false, uploaded.rawText);
    assert.equal(uploaded.data.destPath, "figs/loss_curve.png");
    assert.match(uploaded.data.includegraphics, /\\includegraphics\[[^\]]*\]\{figs\/loss_curve\.png\}/);
    assert.equal(uploaded.data.sizeBytes, TINY_PNG.length);
    assert.ok(fs.existsSync(path.join(repoDir, "figs", "loss_curve.png")));

    const diffCheck = await client.callTool("overleaf_diff", { alias: "paper" });
    assert.equal(diffCheck.isError, false);
    assert.equal(diffCheck.data.dirty, true);
    assert.ok(diffCheck.data.untrackedFiles.includes("figs/loss_curve.png"));
    assert.ok(diffCheck.data.binaryAssets.some((a) => a.path === "figs/loss_curve.png"));

    // Push without approvedByUser: true must fail.
    const unapprovedPush = await client.callTool("overleaf_push", {
      alias: "paper",
      commitMessage: "Update intro and add plot",
      approvedByUser: false,
    });
    assert.equal(unapprovedPush.isError, true);
    assert.match(unapprovedPush.rawText, /approvedByUser/i);

    // Push with empty commit message must fail.
    const emptyMsgPush = await client.callTool("overleaf_push", {
      alias: "paper",
      commitMessage: "   ",
      approvedByUser: true,
    });
    assert.equal(emptyMsgPush.isError, true);

    // Approved push commits and pushes both .tex edits and PNG plot to bare repo.
    const approvedPush = await client.callTool("overleaf_push", {
      alias: "paper",
      commitMessage: "Revise intro and add loss curve",
      approvedByUser: true,
    });
    assert.equal(approvedPush.isError, false, approvedPush.rawText);
    assert.ok(typeof approvedPush.data.commitHash === "string" && approvedPush.data.commitHash.length === 40);

    // Verify bare repo received the commit and both files.
    const verifyClone = path.join(tmpRoot, "verify");
    git(["clone", fixture.bareUrl, verifyClone], tmpRoot);
    assert.ok(fs.existsSync(path.join(verifyClone, "figs", "loss_curve.png")));
    assert.match(
      fs.readFileSync(path.join(verifyClone, "sections", "intro.tex"), "utf8"),
      /\\aiedit\{This is the revised introduction sentence with \$x = 1\$\.\}/,
    );

    // Manage AI edits: add a second edit in main.tex so we verify multi-file remaining count.
    const mainEdit = await client.callTool("overleaf_edit_file", {
      alias: "paper",
      path: "main.tex",
      oldText: "Paper overview paragraph.",
      newText: "\\aiedit{Updated overview paragraph.}",
      colorEdits: true,
    });
    assert.equal(mainEdit.isError, false, mainEdit.rawText);

    const listEdits = await client.callTool("overleaf_manage_ai_edits", {
      alias: "paper",
      action: "list",
    });
    assert.equal(listEdits.isError, false);
    assert.equal(listEdits.data.count, 2);

    // Hide color markers -> flips macro to #1.
    const hideRes = await client.callTool("overleaf_manage_ai_edits", {
      alias: "paper",
      action: "toggle_visibility",
      visible: false,
    });
    assert.equal(hideRes.isError, false);
    assert.equal(hideRes.data.changed, true);
    assert.match(fs.readFileSync(mainPath, "utf8"), /\\providecommand\{\\aiedit\}\[1\]\{#1\}/);

    // Accept only intro.tex -> preamble MUST remain because main.tex still has 1 edit.
    const acceptIntro = await client.callTool("overleaf_manage_ai_edits", {
      alias: "paper",
      action: "accept",
      path: "sections/intro.tex",
    });
    assert.equal(acceptIntro.isError, false, acceptIntro.rawText);
    assert.equal(acceptIntro.data.acceptedCount, 1);
    assert.equal(acceptIntro.data.totalRemainingAcrossProject, 1);
    assert.equal(acceptIntro.data.preambleRemoved, false);
    assert.match(fs.readFileSync(mainPath, "utf8"), />>> antigravity-overleaf-ai-color/);
    assert.doesNotMatch(fs.readFileSync(introPath, "utf8"), /\\aiedit\{/);
    assert.match(
      fs.readFileSync(introPath, "utf8"),
      /This is the revised introduction sentence with \$x = 1\$\./,
    );

    // Accept remaining edit in main.tex -> sentinel preamble MUST be removed cleanly.
    const acceptRest = await client.callTool("overleaf_manage_ai_edits", {
      alias: "paper",
      action: "accept",
    });
    assert.equal(acceptRest.isError, false, acceptRest.rawText);
    assert.equal(acceptRest.data.acceptedCount, 1);
    assert.equal(acceptRest.data.totalRemainingAcrossProject, 0);
    assert.equal(acceptRest.data.preambleRemoved, true);
    const cleanedMain = fs.readFileSync(mainPath, "utf8");
    assert.doesNotMatch(cleanedMain, />>> antigravity-overleaf-ai-color/);
    assert.doesNotMatch(cleanedMain, /\\aiedit\{/);
    assert.match(cleanedMain, /Updated overview paragraph\./);
    assert.match(cleanedMain, /\\usepackage\{graphicx\}/);
  });

  it("discards tracked edits and untracked staged plots, pulls remote updates, and rejects path traversal", async () => {
    await client.request("initialize", { protocolVersion: "2024-11-05" });
    await client.callTool("overleaf_add_project", { alias: "paper", urlOrId: fixture.bareUrl });
    await client.callTool("overleaf_set_mode", { alias: "paper", mode: "read-write" });

    const repoDir = path.join(dataDir, "repos", "paper");
    const introPath = path.join(repoDir, "sections", "intro.tex");

    // Stage a tracked edit and an untracked PNG plot.
    const editRes = await client.callTool("overleaf_edit_file", {
      alias: "paper",
      path: "sections/intro.tex",
      oldText: "Second sentence stays unchanged.",
      newText: "Second sentence temporarily modified.",
    });
    assert.equal(editRes.isError, false);

    const plotRes = await client.callTool("overleaf_upload_asset", {
      alias: "paper",
      sourceLocalPath: plotPath,
      destPath: "figs/temp_plot.png",
    });
    assert.equal(plotRes.isError, false);
    assert.ok(fs.existsSync(path.join(repoDir, "figs", "temp_plot.png")));

    // Discard reverts tracked edits AND deletes untracked staged plot.
    const discarded = await client.callTool("overleaf_discard_changes", { alias: "paper" });
    assert.equal(discarded.isError, false, discarded.rawText);
    assert.ok(discarded.data.reverted.includes("sections/intro.tex"));
    assert.ok(discarded.data.reverted.includes("figs/temp_plot.png"));
    assert.equal(fs.readFileSync(introPath, "utf8"), fixture.introTex);
    assert.equal(fs.existsSync(path.join(repoDir, "figs", "temp_plot.png")), false);

    // Simulate collaborator commit to bare repo and verify overleaf_pull updates local mirror.
    const otherClone = path.join(tmpRoot, "collab");
    git(["clone", fixture.bareUrl, otherClone], tmpRoot);
    git(["config", "user.name", "Collaborator"], otherClone);
    git(["config", "user.email", "collab@example.com"], otherClone);
    const otherMain = path.join(otherClone, "main.tex");
    fs.writeFileSync(
      otherMain,
      fs.readFileSync(otherMain, "utf8").replace("Paper overview paragraph.", "Collaborator overview."),
      "utf8",
    );
    git(["add", "main.tex"], otherClone);
    git(["commit", "-m", "Collaborator update"], otherClone);
    git(["push"], otherClone);

    const pulled = await client.callTool("overleaf_pull", { alias: "paper" });
    assert.equal(pulled.isError, false, pulled.rawText);
    assert.equal(pulled.data.status, "pulled");
    assert.equal(pulled.data.ahead, 0);
    assert.equal(pulled.data.behind, 0);
    assert.match(fs.readFileSync(path.join(repoDir, "main.tex"), "utf8"), /Collaborator overview\./);

    // Path traversal is blocked on read and edit.
    const traversalRead = await client.callTool("overleaf_read_file", {
      alias: "paper",
      path: "../outside.tex",
    });
    assert.equal(traversalRead.isError, true);

    const traversalEdit = await client.callTool("overleaf_edit_file", {
      alias: "paper",
      path: ".git/config",
      oldText: "origin",
      newText: "evil",
    });
    assert.equal(traversalEdit.isError, true);

    // Remote drift: push is rejected, stash_and_pull reconciles non-conflicting local edit.
    const driftClone = path.join(tmpRoot, "collab2");
    git(["clone", fixture.bareUrl, driftClone], tmpRoot);
    git(["config", "user.name", "Collaborator"], driftClone);
    git(["config", "user.email", "collab@example.com"], driftClone);
    const driftMain = path.join(driftClone, "main.tex");
    fs.writeFileSync(
      driftMain,
      fs.readFileSync(driftMain, "utf8").replace("Collaborator overview.", "Collaborator overview v2."),
      "utf8",
    );
    git(["add", "main.tex"], driftClone);
    git(["commit", "-m", "Collaborator v2"], driftClone);
    git(["push"], driftClone);

    const localEdit = await client.callTool("overleaf_edit_file", {
      alias: "paper",
      path: "sections/intro.tex",
      oldText: "Second sentence stays unchanged.",
      newText: "Second sentence edited locally.",
    });
    assert.equal(localEdit.isError, false);

    const driftPush = await client.callTool("overleaf_push", {
      alias: "paper",
      commitMessage: "Should block on drift",
      approvedByUser: true,
    });
    assert.equal(driftPush.isError, true);
    assert.match(driftPush.rawText, /drift/i);

    const reconciled = await client.callTool("overleaf_pull", {
      alias: "paper",
      strategy: "stash_and_pull",
    });
    assert.equal(reconciled.isError, false, reconciled.rawText);
    assert.equal(reconciled.data.status, "reconciled");
    assert.match(fs.readFileSync(path.join(repoDir, "main.tex"), "utf8"), /Collaborator overview v2\./);
    assert.match(fs.readFileSync(introPath, "utf8"), /Second sentence edited locally\./);
  });

  it("rejects overleaf-token authMode for non-overleaf remotes and handles malformed JSON-RPC", async () => {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const badAuthMode = await client.callTool("overleaf_add_project", {
      alias: "custom",
      urlOrId: fixture.bareUrl,
      authMode: "overleaf-token",
    });
    assert.equal(badAuthMode.isError, true);
    assert.match(badAuthMode.rawText, /git\.overleaf\.com/i);

    const parseErrorPromise = new Promise((resolve) => {
      const onLine = (line) => {
        const parsed = JSON.parse(line);
        if (parsed.id === null && parsed.error) {
          client.rl.off("line", onLine);
          resolve(parsed);
        }
      };
      client.rl.on("line", onLine);
    });
    client.proc.stdin.write("{not valid json\n");
    const parseErr = await parseErrorPromise;
    assert.equal(parseErr.error.code, -32700);
  });

  it("refuses to accept unbalanced \\aiedit spans and redacts env secrets in errors", async () => {
    await client.close();
    const secretToken = "olp_super_secret_token_value_12345";
    client = new McpTestClient({
      OVERLEAF_DATA_DIR: dataDir,
      OVERLEAF_GIT_TOKEN: secretToken,
    });
    await client.request("initialize", { protocolVersion: "2024-11-05" });
    await client.callTool("overleaf_add_project", { alias: "paper", urlOrId: fixture.bareUrl });
    await client.callTool("overleaf_set_mode", { alias: "paper", mode: "read-write" });

    // Write unbalanced \aiedit manually (without colorEdits lint).
    const writeUnbalanced = await client.callTool("overleaf_write_file", {
      alias: "paper",
      path: "sections/intro.tex",
      content: "\\section{Intro}\nBroken \\aiedit{unclosed text\n",
    });
    assert.equal(writeUnbalanced.isError, false);

    const acceptFail = await client.callTool("overleaf_manage_ai_edits", {
      alias: "paper",
      action: "accept",
    });
    assert.equal(acceptFail.isError, true);
    assert.match(acceptFail.rawText, /unbalanced/i);

    // Trigger an error whose text would include the secret token and confirm redaction.
    const badAlias = await client.callTool("overleaf_read_file", {
      alias: "paper",
      path: `../${secretToken}.tex`,
    });
    assert.equal(badAlias.isError, true);
    assert.doesNotMatch(badAlias.rawText, new RegExp(secretToken));
    assert.match(badAlias.rawText, /\[REDACTED\]/);

    // Verify 0-byte empty file returns totalLines: 0, startLine: 0, endLine: 0.
    const writeEmpty = await client.callTool("overleaf_write_file", {
      alias: "paper",
      path: "sections/empty.tex",
      content: "",
    });
    assert.equal(writeEmpty.isError, false);
    const readEmpty = await client.callTool("overleaf_read_file", {
      alias: "paper",
      path: "sections/empty.tex",
    });
    assert.equal(readEmpty.isError, false);
    assert.equal(readEmpty.data.totalLines, 0);
    assert.equal(readEmpty.data.startLine, 0);
    assert.equal(readEmpty.data.endLine, 0);
    assert.equal(readEmpty.data.content, "");

    const readEmptySliced = await client.callTool("overleaf_read_file", {
      alias: "paper",
      path: "sections/empty.tex",
      startLine: 1,
      endLine: 5,
    });
    assert.equal(readEmptySliced.isError, false);
    assert.equal(readEmptySliced.data.totalLines, 0);
    assert.equal(readEmptySliced.data.startLine, 0);
    assert.equal(readEmptySliced.data.endLine, 0);
    assert.equal(readEmptySliced.data.content, "");
  });

  it("redacts trimmed form of whitespace-padded env token values in error output", async () => {
    await client.close();
    const trimmedToken = "olp_padded_secret_token_67890";
    const customTrimmed = "olp_custom_padded_token_54321";
    client = new McpTestClient({
      OVERLEAF_DATA_DIR: dataDir,
      OVERLEAF_GIT_TOKEN: `  ${trimmedToken}  \n`,
      CUSTOM_PADDED_TOKEN: `\t${customTrimmed} `,
    });
    await client.request("initialize", { protocolVersion: "2024-11-05" });
    await client.callTool("overleaf_add_project", { alias: "paper", urlOrId: fixture.bareUrl });

    const errDefault = await client.callTool("overleaf_read_file", {
      alias: "paper",
      path: `../${trimmedToken}.tex`,
    });
    assert.equal(errDefault.isError, true);
    assert.equal(errDefault.rawText.includes(trimmedToken), false);
    assert.match(errDefault.rawText, /\[REDACTED\]/);

    const errCustom = await client.callTool("overleaf_add_project", {
      alias: "custom-padded",
      urlOrId: `file:///nonexistent/${customTrimmed}`,
      tokenEnvVar: "CUSTOM_PADDED_TOKEN",
    });
    assert.equal(errCustom.isError, true);
    assert.equal(errCustom.rawText.includes(customTrimmed), false);
    assert.match(errCustom.rawText, /\[REDACTED\]/);
  });
});
