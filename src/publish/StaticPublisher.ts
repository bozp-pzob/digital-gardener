import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { getGardenPaths, loadProjectConfig } from "../core/config.js";
import { scanSecrets, type SecretFinding } from "../core/sanitizer.js";
import { assertValidSlug } from "../core/slug.js";
import type { GardenStorage } from "../storage/GardenStorage.js";
import { sha256Text } from "../storage/noteRenderer.js";
import { VIEWER_INDEX_HTML, VIEWER_READER_JS, VIEWER_STYLES_CSS } from "./viewerAssets.js";

export const OUTPUT_MARKER_FILENAME = ".digital-gardener-output";
export const ALLOWLIST_FILENAME = "publish-allowlist.json";

const PublishAllowlistSchema = z.array(
  z.object({
    rule: z.string().min(1),
    matchHash: z.string().min(16),
  })
);

export interface GardenManifestV1 {
  specVersion: "1.0";
  id: string;
  title: string;
  description: string;
  homepage?: string;
  updated: string;
  notes: Array<{
    id: string;
    slug: string;
    kind: "clipping" | "evergreen";
    title: string;
    version: number;
    sha256: string;
    path: string;
    tags: string[];
    updated: string;
  }>;
}

export interface PublishOptions {
  rootDir: string;
  outDir: string;
  storage: GardenStorage;
  fromDb?: boolean;
  verifyCommitted?: boolean;
}

export interface PublishResult {
  outDir: string;
  notesPublished: number;
  privateNotesSkipped: number;
  manifestPath: string;
}

function loadPublishAllowlist(stateDir: string): Set<string> {
  const filePath = path.join(stateDir, ALLOWLIST_FILENAME);
  if (!fs.existsSync(filePath)) return new Set();
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  const entries = PublishAllowlistSchema.parse(raw);
  return new Set(entries.map((e) => `${e.rule}:${e.matchHash}`));
}

function validateOutDirSafety(rootDir: string, outDir: string): string {
  const paths = getGardenPaths(rootDir);
  const resolvedOut = path.resolve(outDir);
  const resolvedHome = path.resolve(os.homedir());
  const resolvedGarden = path.resolve(paths.notesDir);

  if (resolvedOut === resolvedHome || resolvedOut === path.parse(resolvedOut).root) {
    throw new Error(`Refusing unsafe --out path: ${resolvedOut}`);
  }
  if (
    resolvedOut === resolvedGarden ||
    resolvedOut.startsWith(`${resolvedGarden}${path.sep}`)
  ) {
    throw new Error(`Refusing --out inside ./garden/ (${resolvedOut})`);
  }

  if (fs.existsSync(resolvedOut)) {
    const stat = fs.lstatSync(resolvedOut);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing --out that is a symlink or non-directory: ${resolvedOut}`);
    }
    const entries = fs.readdirSync(resolvedOut);
    const hasMarker = entries.includes(OUTPUT_MARKER_FILENAME);
    if (entries.length > 0 && !hasMarker) {
      throw new Error(
        `Refusing to overwrite non-empty directory "${resolvedOut}" that was not created by digital-gardener publish (missing ${OUTPUT_MARKER_FILENAME}).`
      );
    }
  }

  return resolvedOut;
}

/**
 * Publishes strictly from a consistent SQLite snapshot of active `visibility = 'public'` notes:
 * - Never walks `./garden/` or follows symlinks.
 * - Builds in a fresh staging directory, scans the EXACT staged bytes for secrets, then swaps atomically.
 * - Emits `index.html`, external `reader.js`, `styles.css`, `notes/<slug>.md`, and matching `garden.json`.
 */
export async function publishStaticGarden(options: PublishOptions): Promise<PublishResult> {
  const paths = getGardenPaths(options.rootDir);
  const resolvedOut = validateOutDirSafety(options.rootDir, options.outDir);

  const proposals = await options.storage.listProposals();
  if (proposals.length > 0 && !options.fromDb) {
    throw new Error(
      `Found ${proposals.length} unresolved human-edit proposal(s) in .garden-proposals/. Resolve them with "digital-gardener proposals accept|discard" or pass --from-db to publish the DB snapshot.`
    );
  }

  const projectConfig = loadProjectConfig(options.rootDir);
  const { notes: allPublicNotes, excludedPrivateCount } =
    await options.storage.exportAllNotesSnapshot({ visibility: "public" });
  const allowlist = loadPublishAllowlist(paths.stateDir);

  // When --verify-committed is set (used by CI deploy on main push), ONLY export public notes
  // whose exact SHA-256 matches the human-reviewed committed file in `./garden/<slug>.md`.
  const notesToPublish = options.verifyCommitted
    ? allPublicNotes.filter((note) => {
        const committedPath = path.join(paths.notesDir, `${note.slug}.md`);
        try {
          const stat = fs.lstatSync(committedPath);
          if (stat.isSymbolicLink() || !stat.isFile()) return false;
          const committedBytes = fs.readFileSync(committedPath, "utf8");
          return sha256Text(committedBytes) === sha256Text(note.bodyMd);
        } catch {
          return false;
        }
      })
    : allPublicNotes;

  const parentDir = path.dirname(resolvedOut);
  fs.mkdirSync(parentDir, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(parentDir, ".dg-publish-stage-"));

  try {
    const notesOutDir = path.join(stagingDir, "notes");
    fs.mkdirSync(notesOutDir, { recursive: true });

    const manifestNotes: GardenManifestV1["notes"] = [];
    const stagedFilesForScan: Array<{ relPath: string; content: string }> = [];

    for (const note of notesToPublish) {
      assertValidSlug(note.slug);
      const relPath = `notes/${note.slug}.md`;
      const absNotePath = path.join(stagingDir, relPath);
      fs.writeFileSync(absNotePath, note.bodyMd, "utf8");
      stagedFilesForScan.push({ relPath, content: note.bodyMd });

      manifestNotes.push({
        id: note.id,
        slug: note.slug,
        kind: note.kind,
        title: note.title,
        version: note.version,
        sha256: sha256Text(note.bodyMd),
        path: relPath,
        tags: note.tags,
        updated: new Date(note.updatedAt * 1000).toISOString(),
      });
    }

    const manifest: GardenManifestV1 = {
      specVersion: "1.0",
      id: projectConfig.id,
      title: projectConfig.title,
      description: projectConfig.description,
      ...(projectConfig.homepage ? { homepage: projectConfig.homepage } : {}),
      updated: new Date().toISOString(),
      notes: manifestNotes,
    };

    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    fs.writeFileSync(path.join(stagingDir, "garden.json"), manifestText, "utf8");
    fs.writeFileSync(path.join(stagingDir, "index.html"), VIEWER_INDEX_HTML, "utf8");
    fs.writeFileSync(path.join(stagingDir, "reader.js"), VIEWER_READER_JS, "utf8");
    fs.writeFileSync(path.join(stagingDir, "styles.css"), VIEWER_STYLES_CSS, "utf8");
    fs.writeFileSync(path.join(stagingDir, OUTPUT_MARKER_FILENAME), "digital-gardener-static-v1\n", "utf8");

    stagedFilesForScan.push(
      { relPath: "garden.json", content: manifestText },
      { relPath: "index.html", content: VIEWER_INDEX_HTML },
      { relPath: "reader.js", content: VIEWER_READER_JS }
    );

    // Scan the EXACT bytes staged for publication
    const blockingFindings: Array<{ relPath: string; finding: SecretFinding }> = [];
    for (const file of stagedFilesForScan) {
      for (const finding of scanSecrets(file.content)) {
        const key = `${finding.rule}:${finding.matchHash}`;
        if (!allowlist.has(key)) {
          blockingFindings.push({ relPath: file.relPath, finding });
        }
      }
    }

    if (blockingFindings.length > 0) {
      const details = blockingFindings
        .slice(0, 10)
        .map(
          (b) =>
            `  - ${b.relPath}: ${b.finding.rule} (${b.finding.preview}, hash=${b.finding.matchHash.slice(0, 16)})`
        )
        .join("\n");
      throw new Error(
        `Publish aborted: secret scanner found ${blockingFindings.length} unallowlisted finding(s):\n${details}\nRemove the secret or add the exact { rule, matchHash } to .digital-gardener/${ALLOWLIST_FILENAME}.`
      );
    }

    // Atomic swap into resolvedOut
    const backupDir = `${resolvedOut}.prev-${Date.now()}`;
    let hadPrevious = false;
    if (fs.existsSync(resolvedOut)) {
      fs.renameSync(resolvedOut, backupDir);
      hadPrevious = true;
    }
    try {
      fs.renameSync(stagingDir, resolvedOut);
    } catch (swapErr) {
      if (hadPrevious && fs.existsSync(backupDir)) {
        fs.renameSync(backupDir, resolvedOut);
      }
      throw swapErr;
    }
    if (hadPrevious) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }

    return {
      outDir: resolvedOut,
      notesPublished: manifestNotes.length,
      privateNotesSkipped: excludedPrivateCount,
      manifestPath: path.join(resolvedOut, "garden.json"),
    };
  } catch (err) {
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
    throw err;
  }
}
