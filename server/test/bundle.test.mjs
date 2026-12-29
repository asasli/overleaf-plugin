import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..", "..");

const ALLOWED_PLUGIN_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

const RESERVED_PREFIXES = ["antigravity", "gemini", "claude", "cursor"];
const KEBAB_CASE_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

function readPluginFile(relPath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relPath), "utf8");
}

function readPluginJson(relPath) {
  return JSON.parse(readPluginFile(relPath));
}

function extractToolNamesFromServer() {
  const serverSource = readPluginFile("server/index.mjs");
  const toolsBlockMatch = serverSource.match(/const TOOLS = \[([\s\S]*?)\n\];/);
  assert.ok(toolsBlockMatch, "Could not locate TOOLS array in server/index.mjs");
  const names = new Set();
  const nameRe = /^\s{4}name:\s*"(overleaf_[a-z0-9_]+)"/gm;
  let match;
  while ((match = nameRe.exec(toolsBlockMatch[1])) !== null) {
    names.add(match[1]);
  }
  assert.ok(names.size > 0, "Expected at least one overleaf_* tool in server/index.mjs");
  return names;
}

function parseFrontmatter(markdown) {
  assert.ok(
    markdown.startsWith("---\n") || markdown.startsWith("---\r\n"),
    "Expected YAML frontmatter opening ---",
  );
  const endMatch = markdown.match(/\r?\n---\r?\n/);
  assert.ok(endMatch, "Expected YAML frontmatter closing ---");
  const raw = markdown.slice(markdown.indexOf("\n") + 1, endMatch.index);
  const fields = {};
  let currentKey = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (kv) {
      currentKey = kv[1];
      let val = kv[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      fields[currentKey] = val === ">" || val === "|" ? "" : val;
    } else if (currentKey && /^\s+/.test(line)) {
      fields[currentKey] = `${fields[currentKey]} ${line.trim()}`.trim();
    } else {
      assert.fail(`Invalid YAML frontmatter line: "${line}"`);
    }
  }
  return fields;
}

describe("Antigravity Overleaf plugin bundle", () => {
  it("has a valid Marketplace-compliant plugin.json manifest", () => {
    const manifest = readPluginJson("plugin.json");

    assert.equal(typeof manifest, "object");
    assert.ok(manifest !== null && !Array.isArray(manifest));

    for (const key of Object.keys(manifest)) {
      assert.ok(
        ALLOWED_PLUGIN_KEYS.has(key),
        `Unsupported top-level key in plugin.json: "${key}"`,
      );
    }

    for (const forbidden of ["$schema", "keywords", "license", "mcpServers"]) {
      assert.equal(
        Object.hasOwn(manifest, forbidden),
        false,
        `Forbidden top-level key in plugin.json: "${forbidden}"`,
      );
    }

    assert.equal(manifest.name, "overleaf");
    assert.match(manifest.name, KEBAB_CASE_RE);
    for (const prefix of RESERVED_PREFIXES) {
      assert.equal(
        manifest.name.startsWith(prefix),
        false,
        `Plugin name must not start with reserved prefix "${prefix}"`,
      );
    }

    assert.equal(manifest.displayName, "Overleaf");
    assert.equal(manifest.version, "0.2.0");
    assert.match(manifest.version, SEMVER_RE);
    assert.equal(typeof manifest.description, "string");
    assert.ok(manifest.description.trim().length >= 20);

    assert.ok(Array.isArray(manifest.suggestedPrompts));
    assert.equal(manifest.suggestedPrompts.length, 3);
    for (const prompt of manifest.suggestedPrompts) {
      assert.equal(typeof prompt, "string");
      assert.ok(prompt.trim().length > 10, "suggestedPrompts entries must be practical non-empty strings");
    }

    assert.equal(typeof manifest.logo, "string");
    assert.ok(!path.isAbsolute(manifest.logo), "logo must be a relative path inside the plugin root");
    const resolvedLogo = path.resolve(PLUGIN_ROOT, manifest.logo);
    assert.ok(
      resolvedLogo.startsWith(PLUGIN_ROOT + path.sep),
      "logo path must stay inside the plugin root",
    );
    assert.ok(fs.existsSync(resolvedLogo), `logo file does not exist: ${manifest.logo}`);
  });

  it("has a valid 1:1 square SVG logo at assets/logo.svg", () => {
    const svg = readPluginFile("assets/logo.svg");

    assert.match(svg, /<svg\b[^>]*>/);
    assert.match(svg, /<\/svg>\s*$/);
    assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

    const viewBoxMatch = svg.match(/viewBox="([^"]+)"/);
    assert.ok(viewBoxMatch, "assets/logo.svg must define a viewBox attribute");
    const parts = viewBoxMatch[1].trim().split(/\s+/).map(Number);
    assert.equal(parts.length, 4, "viewBox must have 4 numeric values");
    assert.ok(parts.every((n) => Number.isFinite(n)), "viewBox values must be finite numbers");
    const [, , width, height] = parts;
    assert.ok(width > 0 && height > 0, "viewBox width and height must be positive");
    assert.equal(width, height, "assets/logo.svg viewBox must be a 1:1 square");
    assert.match(svg, /<(?:path|circle|rect|polygon|polyline|ellipse|line)\b/);
  });

  it("ships valid Claude Code and Codex plugin manifests with matching versions", () => {
    const rootManifest = readPluginJson("plugin.json");
    const pkg = readPluginJson("package.json");
    const claudeManifest = readPluginJson(".claude-plugin/plugin.json");
    const claudeMcp = readPluginJson(".mcp.json");
    const codexManifest = readPluginJson(".codex-plugin/plugin.json");
    const codexMcp = readPluginJson(".codex-plugin/mcp.json");

    assert.equal(pkg.version, rootManifest.version);
    assert.equal(claudeManifest.name, "overleaf");
    assert.equal(claudeManifest.version, rootManifest.version);
    assert.equal(claudeManifest.skills, "./skills/");
    assert.equal(claudeManifest.mcpServers, "./.mcp.json");
    assert.equal(claudeMcp.mcpServers["overleaf-git"].command, "node");
    assert.deepEqual(claudeMcp.mcpServers["overleaf-git"].args, ["${CLAUDE_PLUGIN_ROOT}/server/index.mjs"]);

    assert.equal(codexManifest.name, "overleaf");
    assert.equal(codexManifest.version, rootManifest.version);
    assert.equal(codexManifest.skills, "./skills/");
    assert.equal(codexManifest.mcpServers, "./.codex-plugin/mcp.json");
    assert.equal(codexMcp.mcpServers["overleaf-git"].command, "node");
    assert.deepEqual(codexMcp.mcpServers["overleaf-git"].args, ["server/index.mjs"]);

    const readme = readPluginFile("README.md");
    assert.match(readme, /Claude Code/);
    assert.match(readme, /Claude Desktop/);
    assert.match(readme, /OpenAI Codex/);
  });

  it("does not ship auth.json for stdio MCP auth and documents 0600 credentials.json setup", () => {
    assert.equal(
      fs.existsSync(path.join(PLUGIN_ROOT, "auth.json")),
      false,
      "auth.json must not be shipped because Antigravity auth.json env injection does not feed stdio MCP servers",
    );
    const readme = readPluginFile("README.md");
    assert.match(readme, /credentials\.json/);
    assert.match(readme, /0600/);
    assert.match(readme, /olp_/);
    const skill = readPluginFile("skills/overleaf/SKILL.md");
    assert.match(skill, /credentials\.json/);
  });

  it("has a clean mcp_config.json without hardcoded secrets or empty env overrides", () => {
    const raw = readPluginFile("mcp_config.json");
    const config = JSON.parse(raw);

    assert.ok(config && typeof config === "object" && !Array.isArray(config));
    assert.ok(config.mcpServers && typeof config.mcpServers === "object");

    const server = config.mcpServers["overleaf-git"];
    assert.ok(server && typeof server === "object", 'Missing mcpServers["overleaf-git"]');
    assert.equal(server.command, "node");
    assert.deepEqual(server.args, ["server/index.mjs"]);

    const serverPath = path.resolve(PLUGIN_ROOT, server.args[0]);
    assert.ok(fs.existsSync(serverPath), `MCP server script not found: ${server.args[0]}`);

    assert.equal(/olp_[A-Za-z0-9]+/.test(raw), false, "mcp_config.json must not contain Overleaf tokens");
    if (server.env !== undefined) {
      assert.ok(server.env && typeof server.env === "object" && !Array.isArray(server.env));
      assert.equal(
        Object.hasOwn(server.env, "OVERLEAF_GIT_TOKEN"),
        false,
        "mcp_config.json must not override OVERLEAF_GIT_TOKEN",
      );
      for (const [key, val] of Object.entries(server.env)) {
        assert.notEqual(
          val,
          "",
          `mcp_config.json must not set empty-string env override for "${key}"`,
        );
      }
    }
  });

  it("has plain-markdown rules/AGENTS.md with no frontmatter and required guardrails", () => {
    const rules = readPluginFile("rules/AGENTS.md");

    assert.equal(rules.startsWith("---"), false, "rules/AGENTS.md must not start with YAML frontmatter");
    assert.match(rules, /read-only/i);
    assert.match(rules, /overleaf_set_mode/);
    assert.match(rules, /read-write/);
    assert.match(rules, /overleaf_push/);
    assert.match(rules, /plot|figure|upload/i);
    assert.match(rules, /browser/i);
    assert.match(rules, /diff/i);
    assert.match(rules, /overleaf_session2/);
    assert.match(rules, /OVERLEAF_GIT_TOKEN/);
    assert.match(rules, /\\aiedit\{/);
    assert.match(rules, /ai-color-latex\.md/);
  });

  it("has valid SKILL.md frontmatter, comprehensive references, and accurate tool names", () => {
    const skill = readPluginFile("skills/overleaf/SKILL.md");
    const fm = parseFrontmatter(skill);

    assert.equal(fm.name, "overleaf");
    assert.equal(typeof fm.description, "string");
    assert.ok(fm.description.length >= 20, "SKILL.md description should be informative");

    assert.match(skill, /Git/i);
    assert.match(skill, /Browser/i);
    assert.match(skill, /ZIP/i);
    assert.match(skill, /\\begin\{figure\}/);
    assert.match(skill, /\\caption\{\\aiedit\{/);
    assert.match(skill, /\\label\{fig:/);
    assert.match(skill, /\\aiedit/);
    assert.match(skill, /toggle_visibility|hide/i);
    assert.match(skill, /accept/i);

    const aiColorRef = readPluginFile("skills/overleaf/references/ai-color-latex.md");
    assert.ok(aiColorRef.trim().length > 200, "ai-color-latex.md must be non-empty and detailed");
    assert.match(aiColorRef, /xcolor/);
    assert.match(aiColorRef, /\\aiedit/);
    assert.match(aiColorRef, /\\aidel/);

    const freeRef = readPluginFile("skills/overleaf/references/free-workflows.md");
    assert.ok(freeRef.trim().length > 200, "free-workflows.md must be non-empty and detailed");
    assert.match(freeRef, /browser_sandbox\/uploads\//);
    assert.match(freeRef, /ZIP/i);

    const validTools = extractToolNamesFromServer();
    for (const docPath of [
      "rules/AGENTS.md",
      "skills/overleaf/SKILL.md",
      "skills/overleaf/references/ai-color-latex.md",
      "skills/overleaf/references/free-workflows.md",
      "README.md",
    ]) {
      const content = readPluginFile(docPath);
      const referenced = new Set(content.match(/\boverleaf_[a-z0-9_]+\b/g) ?? []);
      for (const toolName of referenced) {
        if (toolName === "overleaf_session2") continue;
        assert.ok(
          validTools.has(toolName),
          `${docPath} references unknown MCP tool "${toolName}"`,
        );
      }
    }
  });

  it("has a complete README.md covering Paid, Free, AI Color, Plots, and Marketplace submission", () => {
    const readme = readPluginFile("README.md");

    assert.match(readme, /Paid/i);
    assert.match(readme, /git\.overleaf\.com/);
    assert.match(readme, /OVERLEAF_GIT_TOKEN/);
    assert.match(readme, /Free/i);
    assert.match(readme, /Browser/i);
    assert.match(readme, /ZIP/i);
    assert.match(readme, /AI Color/i);
    assert.match(readme, /\\aiedit/);
    assert.match(readme, /plot|figure/i);
    assert.match(readme, /overleaf_upload_asset/);
    assert.match(readme, /Marketplace/i);
    assert.match(readme, /agy plugin validate --strict/);
    assert.match(readme, /GitHub/i);
    assert.match(readme, /submission/i);
  });
});
