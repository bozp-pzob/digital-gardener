import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/cli/logger.js";
import type { SafeFetch } from "../src/core/safeFetch.js";
import { ALLOWLIST_FILENAME, publishStaticGarden } from "../src/publish/StaticPublisher.js";
import { addAndHarvestSource } from "../src/sources/harvest.js";
import { GardenStorage } from "../src/storage/GardenStorage.js";
import { MarkdownProjector } from "../src/storage/MarkdownProjector.js";

const tempDirs: string[] = [];

function makeWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dg-p3-test-"));
  tempDirs.push(dir);
  return {
    rootDir: dir,
    stateDir: path.join(dir, ".digital-gardener"),
    dbPath: path.join(dir, ".digital-gardener", "garden.sqlite"),
    notesDir: path.join(dir, "garden"),
    proposalsDir: path.join(dir, ".garden-proposals"),
    outDir: path.join(dir, "dist-garden"),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("StaticPublisher", () => {
  it("publishes strictly from SQLite snapshot (public only), ignores stray files, and emits CSP-hardened reader", async () => {
    const ws = makeWorkspace();
    fs.mkdirSync(ws.stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(ws.rootDir, "garden.config.json"),
      JSON.stringify({ id: "github:test/garden", title: "Test Garden", description: "Public docs" }),
      "utf8"
    );

    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });

      const pubSource = await storage.upsertSource({
        type: "url",
        canonicalKey: "https://example.com/pub",
        visibility: "public",
        name: "Public Doc",
        config: { url: "https://example.com/pub" },
      });
      await storage.commitHarvestBatch(
        pubSource.id,
        0,
        [{ externalId: "p1", url: "https://example.com/pub", title: "Public Note", text: "Safe public documentation content.", publishedAt: null }],
        null
      );

      const privSource = await storage.upsertSource({
        type: "github",
        canonicalKey: "github:acme/private",
        visibility: "private",
        name: "Private Repo",
        config: { owner: "acme", repo: "private" },
      });
      await storage.commitHarvestBatch(
        privSource.id,
        0,
        [{ externalId: "priv1", url: "https://github.com/acme/private", title: "Secret Roadmap", text: "Confidential internal plans.", publishedAt: null }],
        null
      );

      await projector.reconcilePending();

      // Drop a stray personal note directly into ./garden/ — publish MUST ignore it!
      fs.writeFileSync(path.join(ws.notesDir, "my-personal-diary.md"), "Private journal", "utf8");

      const res = await publishStaticGarden({
        rootDir: ws.rootDir,
        outDir: ws.outDir,
        storage,
      });

      expect(res.notesPublished).toBe(1);
      expect(res.privateNotesSkipped).toBe(1);

      const manifest = JSON.parse(fs.readFileSync(res.manifestPath, "utf8"));
      expect(manifest.specVersion).toBe("1.0");
      expect(manifest.notes.length).toBe(1);
      expect(manifest.notes[0].slug).toBe("public-note");
      expect(manifest.notes[0].path).toBe("notes/public-note.md");
      expect(fs.existsSync(path.join(ws.outDir, manifest.notes[0].path))).toBe(true);
      expect(fs.existsSync(path.join(ws.outDir, "notes/my-personal-diary.md"))).toBe(false);
      expect(fs.existsSync(path.join(ws.outDir, "notes/secret-roadmap.md"))).toBe(false);
      expect(fs.existsSync(path.join(ws.outDir, "index.html"))).toBe(true);
      expect(fs.existsSync(path.join(ws.outDir, "reader.js"))).toBe(true);
      expect(fs.readFileSync(path.join(ws.outDir, "index.html"), "utf8")).toContain(
        "default-src 'none'; script-src 'self'"
      );
      expect(fs.readFileSync(path.join(ws.outDir, "reader.js"), "utf8")).not.toContain("innerHTML");

      // Refuses overwriting an unrelated non-empty directory
      const unrelatedDir = path.join(ws.rootDir, "existing-files");
      fs.mkdirSync(unrelatedDir, { recursive: true });
      fs.writeFileSync(path.join(unrelatedDir, "important.txt"), "keep", "utf8");
      await expect(
        publishStaticGarden({ rootDir: ws.rootDir, outDir: unrelatedDir, storage })
      ).rejects.toThrow(/missing \.digital-gardener-output/);
    } finally {
      await storage.close();
    }
  });

  it("fails closed if an unallowlisted secret exists in staged output and allows exact allowlist entry", async () => {
    const ws = makeWorkspace();
    fs.mkdirSync(ws.stateDir, { recursive: true });
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const db = storage.getRawDbForTesting();
      // Inject a secret-shaped token directly into a note body to verify pre-publish scanner gate
      const leakedBody = "---\ntitle: Leak\n---\nToken sk-proj-abcdefghijklmnopqrstuvwxyz123456\n";
      await db.run(
        `INSERT INTO notes (id, kind, visibility, slug, title, tags_text, body_md, version, created_at, updated_at)
         VALUES ('n-leak', 'evergreen', 'public', 'leak-note', 'Leak', '', ?, 1, 1, 1)`,
        leakedBody
      );

      await expect(
        publishStaticGarden({ rootDir: ws.rootDir, outDir: ws.outDir, storage })
      ).rejects.toThrow(/Publish aborted: secret scanner/);
      expect(fs.existsSync(ws.outDir)).toBe(false);

      // Targeted allowlist permits exact { rule, matchHash }
      const crypto = await import("node:crypto");
      const hash = crypto
        .createHash("sha256")
        .update("sk-proj-abcdefghijklmnopqrstuvwxyz123456")
        .digest("hex");
      fs.writeFileSync(
        path.join(ws.stateDir, ALLOWLIST_FILENAME),
        JSON.stringify([{ rule: "openai_key", matchHash: hash }]),
        "utf8"
      );

      const res = await publishStaticGarden({ rootDir: ws.rootDir, outDir: ws.outDir, storage });
      expect(res.notesPublished).toBe(1);
    } finally {
      await storage.close();
    }
  });
});

describe("Read-only MCP stdio server", () => {
  it("speaks strict JSON-RPC on stdout with zero log pollution, exposes 3 read-only tools, and defangs output", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    const projector = new MarkdownProjector({
      storage,
      notesDir: ws.notesDir,
      proposalsDir: ws.proposalsDir,
    });
    const mockHttp: SafeFetch = async (url) => ({
      url,
      status: 200,
      headers: new Headers({ "content-type": "text/html" }),
      bodyText: `<html><head><title>MCP Guide</title></head><body><article><h1>MCP Guide</h1><p>SQLite FTS5 powers instant local search.\u202E</p></article></body></html>`,
      bodyBytes: 180,
    });
    await addAndHarvestSource({
      rawTarget: "https://example.com/mcp-guide",
      storage,
      projector,
      logger: createLogger({ quiet: true }),
      http: mockHttp,
    });
    await storage.close();

    const cliPath = path.resolve("dist/cli/main.js");
    const env = { ...process.env };
    delete env.OPENAI_API_KEY;
    delete env.OPENROUTER_API_KEY;

    const child = spawn(process.execPath, [cliPath, "--dir", ws.rootDir, "mcp"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses: any[] = [];
    let buffer = "";
    const waitForResponses = (count: number) =>
      new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error(`Timed out waiting for ${count} MCP responses; got ${responses.length}`)),
          8000
        );
        const check = () => {
          if (responses.length >= count) {
            clearTimeout(timeout);
            resolve();
          }
        };
        child.stdout.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            // Every stdout line MUST be strictly valid JSON-RPC (no stray logs!)
            responses.push(JSON.parse(line));
          }
          check();
        });
      });

    try {
      const send = (msg: object) => child.stdin.write(`${JSON.stringify(msg)}\n`);
      const p4 = waitForResponses(4);

      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "search", arguments: { query: "instant local" } },
      });
      send({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "read_note", arguments: { slug_or_id: "mcp-guide" } },
      });

      await p4;

      const toolsResp = responses.find((r) => r.id === 2);
      const toolNames = toolsResp.result.tools.map((t: any) => t.name).sort();
      expect(toolNames).toEqual(["list_notes", "read_note", "search"]);

      const searchResp = responses.find((r) => r.id === 3);
      const searchJson = JSON.parse(searchResp.result.content[0].text);
      expect(searchJson.trust).toBe("untrusted_external");
      expect(searchJson.count).toBe(1);
      expect(searchJson.results[0].slug).toBe("mcp-guide");

      const readResp = responses.find((r) => r.id === 4);
      const readJson = JSON.parse(readResp.result.content[0].text);
      expect(readJson.trust).toBe("untrusted_external");
      expect(readJson.body).toContain("hxxps://example.com/mcp-guide");
      expect(readJson.body).not.toContain("\u202E");
    } finally {
      child.kill("SIGTERM");
    }
  });
});
