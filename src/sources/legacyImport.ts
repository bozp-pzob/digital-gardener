import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { open } from "sqlite";
import sqlite3 from "sqlite3";
import { z } from "zod";
import type { GardenStorage } from "../storage/GardenStorage.js";
import type { HarvestedItem } from "../core/types.js";

const pipeline = z.object({
  storage: z.array(z.object({ type: z.string(), params: z.unknown() })),
  sources: z.array(z.object({ type: z.string(), name: z.string() })),
});
const sqliteParams = z.object({ dbPath: z.string().min(1) });

/** Treat configs as data. Never execute plugins, resolve secrets or follow remote URLs. */
export function readLegacyConfig(filename: string, override?: string) {
  const config = pipeline.parse(JSON.parse(fs.readFileSync(filename, "utf8")));
  const stores = config.storage.filter(s => s.type === "SQLiteStorage");
  if (!override && stores.length !== 1) {
    throw new Error("Specify --database for a config without exactly one SQLiteStorage.");
  }
  const configured = override ?? sqliteParams.parse(stores[0]!.params).dbPath;
  if (!override && configured.startsWith("process.env.")) {
    throw new Error("Pass --database explicitly for an environment-based dbPath.");
  }
  const root = path.dirname(path.resolve(filename));
  const base = path.basename(root) === "config" ? path.dirname(root) : root;
  const database = fs.realpathSync(override ? path.resolve(override) : path.resolve(base, configured));
  if (!fs.statSync(database).isFile()) throw new Error("Expected a SQLite file.");
  return { database, sources: config.sources };
}

interface LegacyRow {
  id: number;
  title: string | null;
  body: string | null;
  link: string | null;
  date: number | null;
  type: string;
  source: string;
}

export async function importLegacy(
  storage: GardenStorage,
  input: ReturnType<typeof readLegacyConfig>
) {
  const db = await open({
    filename: input.database, driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY,
  });
  const totals = { newItems: 0, newRevisions: 0, unchanged: 0, skipped: 0 };
  try {
    await db.exec("PRAGMA trusted_schema = OFF; BEGIN;");
    const tables = await db.all<{ name: string }[]>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('items','summary')"
    );
    if (!tables.some(t => t.name === "items")) throw new Error("Missing legacy items table.");
    const queries = new Map([
      ["items", "SELECT id, type, source, title, text AS body, link, date FROM items"],
      ["summary", "SELECT id, type, 'summary' AS source, title, COALESCE(NULLIF(markdown,''), categories) AS body, NULL AS link, date FROM summary"],
    ]);
    // Validate both schemas before writing anything into the garden.
    for (const { name } of tables) await db.get(queries.get(name) + " LIMIT 0");
    const key = createHash("sha256").update(input.database).digest("hex");
    const source = await storage.upsertSource({
      type: "legacy", canonicalKey: "legacy:" + key, visibility: "private",
      name: path.basename(input.database), config: { sources: input.sources.map(s => s.name), plugins: input.sources.map(s => s.type) },
    });
    let generation = source.cursorGeneration;
    for (const { name } of tables) {
      let lastId = 0;
      while (true) {
        const rows = await db.all<LegacyRow[]>(
          queries.get(name) + " WHERE id > ? ORDER BY id LIMIT 100", lastId
        );
        if (!rows.length) break;
        const batch: HarvestedItem[] = [];
        for (const row of rows) {
          lastId = row.id;
          const text = row.body?.trim() || row.title?.trim();
          if (!text) { totals.skipped++; continue; }
          batch.push({
            externalId: name + ":" + row.id,
            text, title: row.title || row.source + " " + row.type + " #" + row.id,
            url: row.link,
            publishedAt: row.date && row.date >= 1e12 ? Math.floor(row.date / 1000) : row.date,
            metadata: { source: row.source, type: row.type, legacyId: row.id },
          });
        }
        if (!batch.length) continue;
        const result = await storage.commitHarvestBatch(source.id, generation++, batch, null);
        totals.newItems += result.newItems;
        totals.newRevisions += result.newRevisions;
        totals.unchanged += result.unchangedItems;
        totals.skipped += batch.length - result.newRevisions - result.unchangedItems;
      }
    }
    return totals;
  } finally {
    await db.close();
  }
}
