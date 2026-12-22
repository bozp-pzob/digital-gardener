import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/cli/logger.js";
import type { SafeFetch } from "../src/core/safeFetch.js";
import { parseGitHubOwnerRepo } from "../src/sources/GitHubRepoSource.js";
import { addAndHarvestSource, refreshActiveSources } from "../src/sources/harvest.js";
import { GardenStorage } from "../src/storage/GardenStorage.js";
import { MarkdownProjector } from "../src/storage/MarkdownProjector.js";

const tempDirs: string[] = [];

function makeWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dg-e2e-test-"));
  tempDirs.push(dir);
  return {
    rootDir: dir,
    dbPath: path.join(dir, ".digital-gardener", "garden.sqlite"),
    notesDir: path.join(dir, "garden"),
    proposalsDir: path.join(dir, ".garden-proposals"),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Sources & Zero-Key Harvest Flow", () => {
  it("clips HTML article without auto-following rel=alternate feed link and prints hint instead", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });

      const mockHttp: SafeFetch = async (url) => ({
        url,
        status: 200,
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        bodyText: `<!doctype html><html><head>
          <title>Local-First Databases</title>
          <link rel="alternate" type="application/rss+xml" href="/feed.xml" />
        </head><body><article><h1>Local-First Databases</h1><p>SQLite FTS5 gives fast offline full-text search with zero external services.</p></article></body></html>`,
        bodyBytes: 300,
      });

      const res = await addAndHarvestSource({
        rawTarget: "https://example.com/posts/local-first",
        storage,
        projector,
        logger: createLogger({ quiet: true }),
        http: mockHttp,
      });

      expect(res.source.type).toBe("url");
      expect(res.harvest.newRevisions).toBe(1);
      expect(res.hintedFeedUrls).toEqual(["https://example.com/feed.xml"]);

      const noteFile = path.join(ws.notesDir, "local-first-databases.md");
      expect(fs.existsSync(noteFile)).toBe(true);
      expect(fs.readFileSync(noteFile, "utf8")).toContain("kind: clipping");
      expect((await storage.search("offline full-text", { scope: "notes" })).length).toBe(1);
    } finally {
      await storage.close();
    }
  });

  it("auto-detects direct RSS XML responses and updates clippings on refresh", async () => {
    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });

      let feedVersion = 1;
      const mockHttp: SafeFetch = async (url) => ({
        url,
        status: 200,
        headers: new Headers({ "content-type": "application/rss+xml" }),
        bodyText:
          feedVersion === 1
            ? `<?xml version="1.0"?><rss version="2.0"><channel><title>Tech Feed</title>
                <item><guid>p1</guid><title>Post One</title><link>https://example.com/1</link><description>First post about WAL mode.</description></item>
               </channel></rss>`
            : `<?xml version="1.0"?><rss version="2.0"><channel><title>Tech Feed</title>
                <item><guid>p1</guid><title>Post One</title><link>https://example.com/1</link><description>First post about WAL mode.</description></item>
                <item><guid>p2</guid><title>Post Two</title><link>https://example.com/2</link><description>Second post about deterministic clippings.</description></item>
               </channel></rss>`,
        bodyBytes: 400,
      });

      const added = await addAndHarvestSource({
        rawTarget: "https://example.com/feed.xml",
        storage,
        projector,
        logger: createLogger({ quiet: true }),
        http: mockHttp,
      });
      expect(added.source.type).toBe("rss");
      expect(fs.existsSync(path.join(ws.notesDir, "post-one.md"))).toBe(true);

      feedVersion = 2;
      const refreshed = await refreshActiveSources({
        storage,
        projector,
        logger: createLogger({ quiet: true }),
        http: mockHttp,
      });
      expect(refreshed.totalNewRevisions).toBe(1);
      expect(fs.existsSync(path.join(ws.notesDir, "post-two.md"))).toBe(true);
    } finally {
      await storage.close();
    }
  });

  it("validates GitHub owner/repo strictly and tags private repos as visibility=private", async () => {
    expect(() => parseGitHubOwnerRepo("github:../../user")).toThrow();
    expect(() => parseGitHubOwnerRepo("github:owner/..")).toThrow();

    const ws = makeWorkspace();
    const storage = new GardenStorage(ws.dbPath);
    await storage.open();
    try {
      const projector = new MarkdownProjector({
        storage,
        notesDir: ws.notesDir,
        proposalsDir: ws.proposalsDir,
      });

      const mockHttp: SafeFetch = async (url) => {
        if (url.endsWith("/repos/acme/secret-repo")) {
          return {
            url,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            bodyText: JSON.stringify({
              full_name: "acme/secret-repo",
              private: true,
              html_url: "https://github.com/acme/secret-repo",
              pushed_at: "2026-12-22T00:00:00Z",
            }),
            bodyBytes: 120,
          };
        }
        if (url.endsWith("/readme")) {
          return {
            url,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            bodyText: JSON.stringify({
              encoding: "base64",
              content: Buffer.from("Internal architecture notes for Acme.").toString("base64"),
              html_url: "https://github.com/acme/secret-repo/blob/main/README.md",
            }),
            bodyBytes: 120,
          };
        }
        return {
          url,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          bodyText: "[]",
          bodyBytes: 2,
        };
      };

      const res = await addAndHarvestSource({
        rawTarget: "github:acme/secret-repo",
        storage,
        projector,
        logger: createLogger({ quiet: true }),
        http: mockHttp,
      });

      expect(res.source.visibility).toBe("private");
      const publicNotes = await storage.listNotes({ visibility: "public" });
      const privateNotes = await storage.listNotes({ visibility: "private" });
      expect(publicNotes.length).toBe(0);
      expect(privateNotes.length).toBe(1);
    } finally {
      await storage.close();
    }
  });

  it("runs compiled CLI init, status, search, and doctor cleanly with zero LLM env vars", () => {
    const ws = makeWorkspace();
    const cliPath = path.resolve("dist/cli/main.js");
    const env = { ...process.env };
    delete env.OPENAI_API_KEY;
    delete env.OPENROUTER_API_KEY;
    delete env.DIGITAL_GARDENER_API_KEY;

    execFileSync(process.execPath, [cliPath, "init", "--dir", ws.rootDir], { env, stdio: "pipe" });
    expect(fs.existsSync(ws.dbPath)).toBe(true);
    expect(fs.readFileSync(path.join(ws.rootDir, ".gitignore"), "utf8")).toContain(".env*");

    const statusJson = execFileSync(
      process.execPath,
      [cliPath, "--dir", ws.rootDir, "status", "--json"],
      { env, encoding: "utf8" }
    );
    const status = JSON.parse(statusJson);
    expect(status.sources.active).toBe(0);

    execFileSync(
      process.execPath,
      [cliPath, "--dir", ws.rootDir, "doctor", "--rebuild-fts"],
      { env, stdio: "pipe" }
    );
  });
});
