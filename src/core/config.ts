import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { sanitizeHttpUrl, sanitizeSingleLineText } from "./sanitizer.js";

export const GARDEN_STATE_DIR = ".digital-gardener";
export const GARDEN_DB_FILENAME = "garden.sqlite";
export const GARDEN_CONFIG_FILENAME = "garden.config.json";
export const GARDEN_NOTES_DIR = "garden";
export const GARDEN_PROPOSALS_DIR = ".garden-proposals";

/**
 * Project-level config (`garden.config.json`).
 * Intentionally excludes LLM provider, baseURL, and any secret/env interpolation
 * so cloning an untrusted garden repo cannot hijack API keys or trigger paid spend.
 */
export const ProjectConfigSchema = z
  .object({
    id: z.string().min(1).max(160).default("local/digital-garden"),
    title: z.string().min(1).max(160).default("My Digital Garden"),
    description: z.string().max(500).default("Continuously cultivated Markdown knowledge garden."),
    homepage: z
      .string()
      .url()
      .refine((u) => u.startsWith("https://") || u.startsWith("http://"), {
        message: "homepage must use http or https",
      })
      .optional(),
  })
  .strict();

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const UserLlmConfigSchema = z
  .object({
    provider: z.enum(["openai", "openrouter", "ollama", "custom"]),
    model: z.string().min(1).max(120),
    baseURL: z.string().url().optional(),
  })
  .strict();

export const UserConfigSchema = z
  .object({
    llm: UserLlmConfigSchema.optional(),
    budgets: z
      .object({
        maxRequests: z.number().int().positive().max(1000).default(25),
        maxTokens: z.number().int().positive().max(2_000_000).default(100_000),
        maxCostUsd: z.number().positive().max(100).default(1.0),
      })
      .strict()
      .optional(),
  })
  .strict();

export type UserConfig = z.infer<typeof UserConfigSchema>;

export interface GardenPaths {
  rootDir: string;
  stateDir: string;
  dbPath: string;
  configPath: string;
  notesDir: string;
  proposalsDir: string;
}

export function getGardenPaths(rootDir: string): GardenPaths {
  const resolvedRoot = path.resolve(rootDir);
  const stateDir = path.join(resolvedRoot, GARDEN_STATE_DIR);
  return {
    rootDir: resolvedRoot,
    stateDir,
    dbPath: path.join(stateDir, GARDEN_DB_FILENAME),
    configPath: path.join(resolvedRoot, GARDEN_CONFIG_FILENAME),
    notesDir: path.join(resolvedRoot, GARDEN_NOTES_DIR),
    proposalsDir: path.join(resolvedRoot, GARDEN_PROPOSALS_DIR),
  };
}

export function getUserConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, "digital-gardener");
  }
  return path.join(os.homedir(), ".config", "digital-gardener");
}

export function loadProjectConfig(rootDir: string): ProjectConfig {
  const { configPath } = getGardenPaths(rootDir);
  if (!fs.existsSync(configPath)) {
    return ProjectConfigSchema.parse({});
  }
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
  const parsed = ProjectConfigSchema.parse(raw);
  return {
    id: sanitizeSingleLineText(parsed.id) || "local/digital-garden",
    title: sanitizeSingleLineText(parsed.title) || "My Digital Garden",
    description: sanitizeSingleLineText(parsed.description),
    homepage: parsed.homepage ? (sanitizeHttpUrl(parsed.homepage) ?? undefined) : undefined,
  };
}

export function assertNotSymlinkIfExists(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${filePath}`);
    }
    return true;
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

export function writeProjectConfig(rootDir: string, config: ProjectConfig): void {
  const { configPath } = getGardenPaths(rootDir);
  assertNotSymlinkIfExists(configPath);
  const validated = ProjectConfigSchema.parse(config);
  fs.writeFileSync(configPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
}

export function loadUserConfig(): UserConfig {
  const configPath = path.join(getUserConfigDir(), "config.json");
  if (!fs.existsSync(configPath)) {
    return {};
  }
  const stat = fs.lstatSync(configPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to load symlinked user config: ${configPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
  return UserConfigSchema.parse(raw);
}

/**
 * Walks parent directories to find `.digital-gardener/garden.sqlite`,
 * stopping at the enclosing git repository root or `$HOME` so a hostile parent
 * directory outside the repo cannot shadow a user's garden.
 */
export function discoverGardenRoot(startDir: string, explicitDir?: string): string | null {
  if (explicitDir) {
    const resolved = path.resolve(explicitDir);
    const { dbPath } = getGardenPaths(resolved);
    return fs.existsSync(dbPath) ? resolved : null;
  }

  const homeDir = path.resolve(os.homedir());
  let current = path.resolve(startDir);

  while (true) {
    const { dbPath } = getGardenPaths(current);
    if (fs.existsSync(dbPath)) {
      return current;
    }

    const atGitRoot = fs.existsSync(path.join(current, ".git"));
    const atHome = current === homeDir;
    const parent = path.dirname(current);
    if (atGitRoot || atHome || parent === current) {
      return null;
    }
    current = parent;
  }
}
