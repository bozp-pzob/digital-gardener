import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { open } from "sqlite";
import sqlite3 from "sqlite3";
import { afterEach, expect, it } from "vitest";
import { createLogger } from "../src/cli/logger.js";
import { getGardenPaths } from "../src/core/config.js";
import { refreshActiveSources } from "../src/sources/harvest.js";
import { readLegacyConfig, importLegacy } from "../src/sources/legacyImport.js";
import { GardenStorage } from "../src/storage/GardenStorage.js";
import { MarkdownProjector } from "../src/storage/MarkdownProjector.js";
import { MIGRATION_001_INITIAL } from "../src/storage/migrations/001_initial.js";

const dirs: string[] = [];
function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dg-legacy-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it.each([
  ["elizaos", "2 sources, 2 enrichers, 3 generators"],
  ["hyperfy-discord", "1 sources, 0 enrichers, 2 generators"],
  ["sources", "1 sources, 1 enrichers, 1 generators"],
])("loads the archived %s pipeline without starting collection", (name, counts) => {
  const cwd = workspace();
  const result = execFileSync(process.execPath, [
    path.resolve("dist/index.js"), "--check-config", "--source=" + name + ".json",
  ], { cwd, encoding: "utf8", env: { OPENAI_API_KEY: "offline-placeholder" } });
  expect(result).toContain(counts);
  expect(result).toContain("Configuration validation passed");
  expect(fs.readdirSync(cwd)).toEqual([]);
});

it("imports items and summaries privately, preserves history and never executes a plugin", async () => {
  const root = workspace();
  const paths = getGardenPaths(root);
  fs.mkdirSync(path.join(root, "config"));
  fs.mkdirSync(path.join(root, "data"));
  const config = path.join(root, "config/elizaos.json");
  fs.copyFileSync("config/elizaos.json", config);
  expect(() => readLegacyConfig(config)).toThrow();
  const filename = path.join(root, "data/elizaos.sqlite");
  const db = await open({ filename, driver: sqlite3.Database });
  await db.exec(`
    CREATE TABLE items(id INTEGER PRIMARY KEY, type TEXT, source TEXT, title TEXT, text TEXT, link TEXT, date INTEGER);
    INSERT INTO items VALUES(1,'discordRawData','discord','Thread','original message',NULL,1700000000000);
    CREATE TABLE summary(id INTEGER PRIMARY KEY, type TEXT, title TEXT, markdown TEXT, categories TEXT, date INTEGER);
    INSERT INTO summary VALUES(1,'daily','Daily','private recap',NULL,1700000000);
  `);
  const before = fs.readFileSync(filename);
  const input = readLegacyConfig(config);
  const storage = new GardenStorage(paths.dbPath);
  await storage.open();
  try {
    expect(await importLegacy(storage, input)).toMatchObject({ newItems: 2, newRevisions: 2 });
    expect(await importLegacy(storage, input)).toMatchObject({ unchanged: 2, newRevisions: 0 });
    expect(fs.readFileSync(filename)).toEqual(before);
    await db.run("UPDATE items SET text = 'edited message'");
    expect(await importLegacy(storage, input)).toMatchObject({ newItems: 0, newRevisions: 1 });
    const sources = await storage.listSources();
    expect(sources).toHaveLength(1);
    expect(sources[0]?.config.plugins).toContain("DiscordRawDataSource");
    expect(JSON.stringify(sources)).not.toContain("process.env");
    const projector = new MarkdownProjector({ storage, ...paths });
    const result = await refreshActiveSources({ storage, projector, logger: createLogger() });
    expect(result.refreshedSources).toBe(0);
    expect(fs.readdirSync(paths.notesDir)).toHaveLength(2);
    expect(await storage.listNotes({ visibility: "private" })).toHaveLength(2);
    expect(await storage.listNotes({ visibility: "public" })).toEqual([]);
  } finally {
    await db.close();
    await storage.close();
  }
});

it("upgrades an existing garden with linked items without losing source IDs", async () => {
  const filename = path.join(workspace(), "old.sqlite");
  const db = await open({ filename, driver: sqlite3.Database });
  await db.exec(MIGRATION_001_INITIAL.sql);
  await db.exec(`
    INSERT INTO schema_migrations VALUES (1,0);
    INSERT INTO sources(id,type,canonical_key,name,config_json,created_at)
      VALUES('old','url','https://example.org','old','{}',0);
    INSERT INTO items(id,source_id,external_id,created_at,updated_at) VALUES('i','old','1',0,0);
  `);
  await db.close();
  const storage = new GardenStorage(filename);
  await storage.open();
  try {
    expect((await storage.listSources())[0]?.id).toBe("old");
    expect((await storage.getStatus()).items.total).toBe(1);
  } finally {
    await storage.close();
  }
});

it("runs custom collection and historical plugins against one database, then imports via CLI", async () => {
  const cwd = workspace();
  fs.cpSync("dist", path.join(cwd, "dist"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "config"));
  const config = {
    settings: { runOnce: true, onlyFetch: true },
    sources: [{ type: "LocalSource", name: "local", interval: 1000 }],
    enrichers: [{ type: "LocalEnricher", name: "localEnricher" }],
    storage: [{ type: "SQLiteStorage", name: "db", params: { dbPath: "original.sqlite" } }],
  };
  fs.writeFileSync(path.join(cwd, "config/local.json"), JSON.stringify(config));
  fs.writeFileSync(path.join(cwd, "dist/plugins/sources/LocalSource.js"), `
    exports.LocalSource = class {
      fetchItems() { return this.fetchHistorical("today"); }
      fetchHistorical(cid) {
        return [{cid, source:this.name, type:"article", title:cid, text:"body", date:1700000000}];
      }
    };
  `);
  fs.writeFileSync(path.join(cwd, "dist/plugins/enrichers/LocalEnricher.js"), `
    exports.LocalEnricher = class {
      enrich(items) { return items.map(i => ({...i, text:"enriched"})); }
    };
  `);
  const run = (...args: string[]) => execFileSync(process.execPath, args, {
    cwd, timeout: 10000, env: { NODE_PATH: path.resolve("node_modules") }, stdio: "pipe",
  });
  run("dist/index.js", "--source=local.json");
  run("dist/historical.js", "--source=local.json", "--date=2025-01-01");
  const db = await open({ filename: path.join(cwd, "original.sqlite"), driver: sqlite3.Database });
  try {
    expect(await db.all("SELECT cid, text FROM items ORDER BY id")).toEqual([
      { cid: "today", text: "enriched" }, { cid: "2025-01-01", text: "body" },
    ]);
  } finally {
    await db.close();
  }
  const cli = path.resolve("dist/cli/main.js");
  run(cli, "init");
  run(cli, "import-legacy", "config/local.json");
  expect(fs.readdirSync(path.join(cwd, "garden"))).toHaveLength(2);
  run(cli, "publish");
  expect(fs.readFileSync(path.join(cwd, "dist-garden/garden.json"), "utf8")).not.toContain("enriched");
});
