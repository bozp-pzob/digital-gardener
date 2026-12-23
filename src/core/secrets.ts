import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getUserConfigDir } from "./config.js";

const CredentialsFileSchema = z
  .object({
    OPENAI_API_KEY: z.string().min(1).optional(),
    OPENROUTER_API_KEY: z.string().min(1).optional(),
    DIGITAL_GARDENER_API_KEY: z.string().min(1).optional(),
    DIGITAL_GARDENER_GITHUB_TOKEN: z.string().min(1).optional(),
  })
  .strict();

export type SecretName = keyof z.infer<typeof CredentialsFileSchema>;

const ALLOWED_ENV_SECRETS = new Set<SecretName>([
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "DIGITAL_GARDENER_API_KEY",
  "DIGITAL_GARDENER_GITHUB_TOKEN",
]);

export const PROVIDER_FIXED_ORIGINS = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  github: "https://api.github.com",
} as const;

export function getCredentialsFilePath(): string {
  return path.join(getUserConfigDir(), "credentials.json");
}

/**
 * Loads ~/.config/digital-gardener/credentials.json with strict permission checks.
 * Refuses symlinks, group/world-readable modes, and files owned by another UID on POSIX.
 */
export function loadCredentialsFile(): Partial<Record<SecretName, string>> {
  const filePath = getCredentialsFilePath();
  if (!fs.existsSync(filePath)) {
    return {};
  }

  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to read symlinked credentials file: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Credentials path is not a regular file: ${filePath}`);
  }

  if (process.platform !== "win32") {
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing to read credentials file ${filePath}: permissions must be 0600 (no group/world access).`
      );
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error(`Refusing to read credentials file ${filePath}: owned by another user.`);
    }
  }

  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  return CredentialsFileSchema.parse(raw);
}

export function saveCredentialsFile(secrets: Partial<Record<SecretName, string>>): string {
  const dir = getUserConfigDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(dir, 0o700);
  }
  const filePath = getCredentialsFilePath();
  const validated = CredentialsFileSchema.parse(secrets);
  fs.writeFileSync(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o600);
  }
  return filePath;
}

export function getSecret(name: SecretName): string | undefined {
  if (!ALLOWED_ENV_SECRETS.has(name)) {
    throw new Error(`Secret "${name}" is not on the explicit allowlist.`);
  }
  const fromEnv = process.env[name];
  if (fromEnv && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  const fromFile = loadCredentialsFile()[name];
  return fromFile && fromFile.trim().length > 0 ? fromFile.trim() : undefined;
}

export function resolveProviderCredentials(options: {
  provider: "openai" | "openrouter" | "ollama" | "custom";
  customBaseURL?: string;
}): { baseURL: string; apiKey: string | undefined; isLocal: boolean } {
  if (options.provider === "openai") {
    return {
      baseURL: PROVIDER_FIXED_ORIGINS.openai,
      apiKey: getSecret("OPENAI_API_KEY"),
      isLocal: false,
    };
  }
  if (options.provider === "openrouter") {
    return {
      baseURL: PROVIDER_FIXED_ORIGINS.openrouter,
      apiKey: getSecret("OPENROUTER_API_KEY"),
      isLocal: false,
    };
  }
  if (options.provider === "ollama") {
    const baseURL = options.customBaseURL ?? "http://127.0.0.1:11434/v1";
    return {
      baseURL,
      apiKey: getSecret("DIGITAL_GARDENER_API_KEY") ?? "ollama",
      isLocal: true,
    };
  }

  if (!options.customBaseURL) {
    throw new Error('Custom provider requires an explicit "baseURL" in user config or --base-url.');
  }
  const parsed = new URL(options.customBaseURL);
  const isLocal =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  return {
    baseURL: options.customBaseURL,
    apiKey: getSecret("DIGITAL_GARDENER_API_KEY"),
    isLocal,
  };
}

export function getGitHubTokenForApi(): string | undefined {
  // Never auto-read Actions' write-scoped GITHUB_TOKEN.
  return getSecret("DIGITAL_GARDENER_GITHUB_TOKEN");
}
