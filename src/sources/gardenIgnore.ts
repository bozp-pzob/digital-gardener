import fs from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";

export const GARDENIGNORE_FILENAME = ".gardenignore";

/**
 * Safety defaults always excluded during local directory ingestion so we never
 * ingest VCS internals, Obsidian app config, generated garden state, or secrets.
 */
export const DEFAULT_IGNORE_PATTERNS = [
  ".git/",
  ".obsidian/",
  ".trash/",
  ".digital-gardener/",
  ".garden-proposals/",
  "node_modules/",
  ".DS_Store",
  "Thumbs.db",
  ".env",
  ".env.*",
];

export interface GardenIgnoreMatcher {
  isIgnored(relativePosixPath: string, isDirectory?: boolean): boolean;
  addSubdirectoryIgnore(relativeDirPosix: string, ignoreFilePath: string): void;
}

interface ScopedIgnore {
  prefix: string; // "" for root, or "subdir/" for nested .gardenignore
  matcher: Ignore;
}

function toPosix(relPath: string): string {
  return relPath.split(path.sep).join("/").replace(/^\/+/, "");
}

function readIgnoreFileSafe(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    if (stat.size > 256 * 1024) return null; // cap ignore file size at 256 KiB
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function computeExcludedGardenDirs(canonicalRoot: string, workspaceRoot?: string): string[] {
  if (!workspaceRoot) return [];
  try {
    const realWorkspace = fs.realpathSync(workspaceRoot);
    const managedDirs = [
      path.join(realWorkspace, "garden"),
      path.join(realWorkspace, ".digital-gardener"),
      path.join(realWorkspace, ".garden-proposals"),
      path.join(realWorkspace, "dist-garden"),
    ];
    const extras: string[] = [];
    for (const dir of managedDirs) {
      const rel = path.relative(canonicalRoot, dir);
      if (rel === "") {
        // Scanning the generated garden directory itself is rejected elsewhere; block all here too.
        extras.push("*");
      } else if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
        extras.push(`${toPosix(rel)}/`);
      }
    }
    return extras;
  } catch {
    return [];
  }
}

export function createGardenIgnoreMatcher(
  canonicalRoot: string,
  options: { workspaceRoot?: string; extraPatterns?: string[] } = {}
): GardenIgnoreMatcher {
  const scopes: ScopedIgnore[] = [];

  const rootMatcher = ignore();
  rootMatcher.add(DEFAULT_IGNORE_PATTERNS);
  rootMatcher.add(computeExcludedGardenDirs(canonicalRoot, options.workspaceRoot));

  // If workspace root has a .gardenignore (and is distinct from canonicalRoot), apply it as baseline rules.
  if (options.workspaceRoot) {
    try {
      const realWorkspace = fs.realpathSync(options.workspaceRoot);
      if (realWorkspace !== canonicalRoot) {
        const wsIgnore = readIgnoreFileSafe(path.join(realWorkspace, GARDENIGNORE_FILENAME));
        if (wsIgnore) {
          rootMatcher.add(wsIgnore);
        }
      }
    } catch {
      // ignore unreadable workspace root
    }
  }

  const rootIgnore = readIgnoreFileSafe(path.join(canonicalRoot, GARDENIGNORE_FILENAME));
  if (rootIgnore) {
    rootMatcher.add(rootIgnore);
  }

  if (options.extraPatterns && options.extraPatterns.length > 0) {
    rootMatcher.add(options.extraPatterns);
  }

  scopes.push({ prefix: "", matcher: rootMatcher });

  return {
    addSubdirectoryIgnore(relativeDirPosix: string, ignoreFilePath: string): void {
      const content = readIgnoreFileSafe(ignoreFilePath);
      if (!content) return;
      const cleanPrefix = relativeDirPosix.replace(/^\/+|\/+$/g, "");
      const subMatcher = ignore();
      subMatcher.add(content);
      scopes.push({
        prefix: cleanPrefix ? `${cleanPrefix}/` : "",
        matcher: subMatcher,
      });
    },

    isIgnored(relativePosixPath: string, isDirectory = false): boolean {
      const normalized = relativePosixPath.replace(/^\/+|\/+$/g, "");
      if (!normalized) return false;

      const candidate = isDirectory ? `${normalized}/` : normalized;
      let ignored = false;

      for (const scope of scopes) {
        if (scope.prefix !== "") {
          if (!normalized.startsWith(scope.prefix)) continue;
        }
        const scopedPath = scope.prefix ? candidate.slice(scope.prefix.length) : candidate;
        if (!scopedPath) continue;
        const result = scope.matcher.test(scopedPath);
        if (result.ignored) {
          ignored = true;
        } else if (result.unignored) {
          ignored = false;
        }
      }

      return ignored;
    },
  };
}
