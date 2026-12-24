import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HarvestedItem } from "../core/types.js";
import { extractLocalFile, isSupportedLocalExtension } from "./extractors.js";
import { createGardenIgnoreMatcher, GARDENIGNORE_FILENAME } from "./gardenIgnore.js";
import type { SourceAdapter, SourceFetchResult } from "./types.js";

export const DEFAULT_MAX_LOCAL_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB per file
export const DEFAULT_MAX_LOCAL_FILES = 5000;

export interface LocalFileSourceParams {
  path: string;
  maxFileBytes?: number;
  maxFiles?: number;
}

interface LocalCursorState {
  version: 1;
  /** Map of externalId -> raw file SHA-256 hex digest */
  files: Record<string, string>;
}

function parseLocalCursor(cursor: string | null): LocalCursorState {
  if (!cursor) {
    return { version: 1, files: {} };
  }
  try {
    const parsed = JSON.parse(cursor) as Partial<LocalCursorState>;
    if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === "object") {
      return { version: 1, files: { ...parsed.files } };
    }
  } catch {
    // Corrupted or legacy cursor: treat as fresh scan
  }
  return { version: 1, files: {} };
}

function isPathInsideRoot(candidateRealPath: string, canonicalRoot: string): boolean {
  if (candidateRealPath === canonicalRoot) return true;
  const rootWithSep = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : `${canonicalRoot}${path.sep}`;
  return candidateRealPath.startsWith(rootWithSep);
}

function toPosixRelative(rootDir: string, fullPath: string): string {
  return path.relative(rootDir, fullPath).split(path.sep).join("/");
}

function sha256Buffer(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function detectObsidianVault(canonicalRoot: string): boolean {
  try {
    const stat = fs.lstatSync(path.join(canonicalRoot, ".obsidian"));
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function assertLocalTargetSafe(targetPath: string, workspaceRoot?: string): string {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Local path does not exist: ${targetPath}`);
  }
  const canonicalTarget = fs.realpathSync(resolved);

  if (workspaceRoot) {
    const realWorkspace = fs.realpathSync(workspaceRoot);
    const forbiddenDirs = [
      path.join(realWorkspace, "garden"),
      path.join(realWorkspace, ".digital-gardener"),
      path.join(realWorkspace, ".garden-proposals"),
    ];
    for (const forbidden of forbiddenDirs) {
      if (isPathInsideRoot(canonicalTarget, forbidden)) {
        throw new Error(
          `Refusing to ingest Digital Gardener managed directory (${canonicalTarget}). Point to your source documents or vault instead.`
        );
      }
    }
  }

  return canonicalTarget;
}

export const LocalFileSource: SourceAdapter<LocalFileSourceParams> = {
  type: "local",
  async fetch({ params, cursor, logger, workspaceRoot, visibility }): Promise<SourceFetchResult> {
    const canonicalRoot = assertLocalTargetSafe(params.path, workspaceRoot);
    const maxFileBytes = params.maxFileBytes ?? DEFAULT_MAX_LOCAL_FILE_BYTES;
    const maxFiles = params.maxFiles ?? DEFAULT_MAX_LOCAL_FILES;

    const prevCursor = parseLocalCursor(cursor);
    const nextFiles: Record<string, string> = {};
    const items: HarvestedItem[] = [];

    const rootStat = fs.statSync(canonicalRoot);

    if (rootStat.isFile()) {
      const ext = path.extname(canonicalRoot).toLowerCase();
      if (!isSupportedLocalExtension(canonicalRoot)) {
        throw new Error(
          `Unsupported local file extension "${ext || "(none)"}". Supported formats: .md, .markdown, .txt, .json, .csv, .pdf`
        );
      }
      if (rootStat.size > maxFileBytes) {
        throw new Error(
          `File ${canonicalRoot} exceeds max size limit (${rootStat.size} > ${maxFileBytes} bytes).`
        );
      }

      const relName = path.basename(canonicalRoot);
      const externalId = `file:${relName}`;
      const buffer = fs.readFileSync(canonicalRoot);
      const rawHash = sha256Buffer(buffer);
      nextFiles[externalId] = rawHash;

      if (prevCursor.files[externalId] !== rawHash) {
        const extracted = await extractLocalFile(canonicalRoot, buffer);
        if (extracted && extracted.text.trim()) {
          items.push({
            externalId,
            url: null,
            title: extracted.title,
            text: extracted.text,
            publishedAt: Math.floor(rootStat.mtimeMs / 1000),
            metadata: {
              ...extracted.metadata,
              relativePath: relName,
              fileHash: rawHash,
              fileSize: rootStat.size,
              ...(extracted.tags.length > 0 ? { tags: extracted.tags } : {}),
            },
          });
        }
      }

      const deletedExternalIds = Object.keys(prevCursor.files).filter((id) => !(id in nextFiles));
      return {
        items,
        nextCursor: JSON.stringify({ version: 1, files: nextFiles } satisfies LocalCursorState),
        detectedType: "local",
        detectedName: relName,
        visibility: visibility ?? "private",
        deletedExternalIds,
      };
    }

    if (!rootStat.isDirectory()) {
      throw new Error(`Local source path is neither a regular file nor a directory: ${canonicalRoot}`);
    }

    const isObsidianVault = detectObsidianVault(canonicalRoot);
    const ignoreMatcher = createGardenIgnoreMatcher(canonicalRoot, { workspaceRoot });
    const visitedDirs = new Set<string>();
    let scannedFiles = 0;

    const walk = async (dirPath: string): Promise<void> => {
      const dirStat = fs.statSync(dirPath);
      const dirKey = `${dirStat.dev}:${dirStat.ino}`;
      if (visitedDirs.has(dirKey)) return;
      visitedDirs.add(dirKey);

      const relDir = toPosixRelative(canonicalRoot, dirPath);
      if (relDir) {
        const nestedIgnore = path.join(dirPath, GARDENIGNORE_FILENAME);
        if (fs.existsSync(nestedIgnore)) {
          ignoreMatcher.addSubdirectoryIgnore(relDir, nestedIgnore);
        }
      }

      const entries = fs.readdirSync(dirPath).sort();
      for (const entryName of entries) {
        if (scannedFiles >= maxFiles) {
          logger.warn(`Reached max local file cap (${maxFiles}) under ${canonicalRoot}; remaining files skipped.`);
          return;
        }

        const fullPath = path.join(dirPath, entryName);
        const relPosix = toPosixRelative(canonicalRoot, fullPath);

        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(fullPath);
        } catch {
          continue;
        }

        let realPath = fullPath;
        let effectiveStat = lstat;

        if (lstat.isSymbolicLink()) {
          try {
            realPath = fs.realpathSync(fullPath);
            if (!isPathInsideRoot(realPath, canonicalRoot)) {
              logger.warn(`Skipping symlink escaping local root: ${relPosix}`);
              continue;
            }
            effectiveStat = fs.statSync(realPath);
          } catch {
            logger.warn(`Skipping broken symlink: ${relPosix}`);
            continue;
          }
        }

        if (effectiveStat.isDirectory()) {
          if (ignoreMatcher.isIgnored(relPosix, true)) {
            continue;
          }
          await walk(realPath);
          continue;
        }

        if (!effectiveStat.isFile()) {
          continue;
        }

        if (ignoreMatcher.isIgnored(relPosix, false)) {
          continue;
        }

        if (!isSupportedLocalExtension(fullPath)) {
          continue;
        }

        scannedFiles += 1;

        if (effectiveStat.size > maxFileBytes) {
          logger.warn(`Skipping oversized file (${effectiveStat.size} bytes): ${relPosix}`);
          continue;
        }

        let buffer: Buffer;
        try {
          buffer = fs.readFileSync(realPath);
        } catch (err) {
          logger.warn(`Skipping unreadable file ${relPosix}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }

        const externalId = `file:${relPosix}`;
        const rawHash = sha256Buffer(buffer);
        nextFiles[externalId] = rawHash;

        // Fast incremental skip: if raw file SHA-256 is unchanged since last scan, skip re-parsing (especially PDFs).
        if (prevCursor.files[externalId] === rawHash) {
          continue;
        }

        try {
          const extracted = await extractLocalFile(fullPath, buffer, { isObsidianVault });
          if (!extracted || !extracted.text.trim()) {
            continue;
          }
          items.push({
            externalId,
            url: null,
            title: extracted.title,
            text: extracted.text,
            publishedAt: Math.floor(effectiveStat.mtimeMs / 1000),
            metadata: {
              ...extracted.metadata,
              relativePath: relPosix,
              fileHash: rawHash,
              fileSize: effectiveStat.size,
              ...(extracted.tags.length > 0 ? { tags: extracted.tags } : {}),
            },
          });
        } catch (err) {
          logger.warn(`Failed to extract ${relPosix}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };

    await walk(canonicalRoot);

    const deletedExternalIds = Object.keys(prevCursor.files).filter((id) => !(id in nextFiles));

    return {
      items,
      nextCursor: JSON.stringify({ version: 1, files: nextFiles } satisfies LocalCursorState),
      detectedType: "local",
      detectedName: path.basename(canonicalRoot) || canonicalRoot,
      visibility: visibility ?? "private",
      deletedExternalIds,
    };
  },
};
