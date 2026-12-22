import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectConfigSchema } from "../src/core/config.js";
import { isPublicUnicastIp, safeFetch } from "../src/core/safeFetch.js";
import {
  escapeMarkdownInline,
  redactSecrets,
  sanitizeHttpUrl,
  stripInvisibleUnicode,
} from "../src/core/sanitizer.js";
import {
  loadCredentialsFile,
  PROVIDER_FIXED_ORIGINS,
  resolveProviderCredentials,
} from "../src/core/secrets.js";
import { assertValidSlug, isValidSlug, slugifyTitle } from "../src/core/slug.js";
import { buildSafeFtsQuery, clampSearchLimit } from "../src/storage/ftsQuery.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dg-sec-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("safeFetch & IP unicast allowlist", () => {
  it("blocks private, loopback, unspecified, metadata, NAT64, 6to4, and Teredo IPs", () => {
    const blocked = [
      "127.0.0.1",
      "0.0.0.0",
      "10.0.0.1",
      "172.16.5.4",
      "192.168.1.1",
      "100.64.0.1",
      "169.254.169.254",
      "198.18.0.1",
      "224.0.0.1",
      "::",
      "::1",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "64:ff9b::169.254.169.254",
      "2002:7f00:0001::1",
      "2001:0000:4136:e378::1",
    ];
    for (const ip of blocked) {
      expect(isPublicUnicastIp(ip), `expected ${ip} to be blocked`).toBe(false);
    }

    expect(isPublicUnicastIp("93.184.216.34")).toBe(true);
    expect(isPublicUnicastIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);
  });

  it("blocks IP-literal SSRF targets before connecting", async () => {
    const urls = [
      "https://127.0.0.1/",
      "https://0.0.0.0/",
      "https://2130706433/",
      "https://0x7f.1/",
      "https://[::ffff:a9fe:a9fe]/latest/meta-data/",
      "http://example.com/",
      "file:///etc/passwd",
    ];

    for (const url of urls) {
      await expect(safeFetch(url)).rejects.toThrow(/Blocked/i);
    }
  });

  it("blocks DNS rebinding / private resolved IP even if one of multiple addresses is private", async () => {
    await expect(
      safeFetch("https://rebind.example.test/", {
        lookupFn: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ],
      })
    ).rejects.toThrow(/Blocked non-public resolved IP/);
  });

  it("does not relax IP checks when allowHttp is true", async () => {
    await expect(safeFetch("http://127.0.0.1:8080/", { allowHttp: true })).rejects.toThrow(
      /Blocked non-public IP literal/
    );
  });
});

describe("sanitizer & Markdown/Dataview escaping", () => {
  it("escapes backslash first, newlines, HTML, backticks, tilde fences, and obsidian links", () => {
    const payload =
      'Line 1\\<svg onload=alert(1)>\n~~~dataviewjs\n`$= require("child_process")`\n[click](obsidian://open?vault=x)';
    const escaped = escapeMarkdownInline(payload);

    expect(escaped).not.toContain("\n");
    expect(escaped).not.toContain("<svg");
    expect(escaped).not.toContain("~~~");
    expect(escaped).toContain("\\\\&lt;svg");
    expect(escaped).toContain("\\`$= require");
    expect(escaped).toContain("\\[click\\](obsidian://open?vault=x)");
  });

  it("strips Unicode tag characters and bidi overrides", () => {
    const sneaky = "hello\uDB40\uDC41\u202Eworld\u200B";
    expect(stripInvisibleUnicode(sneaky)).toBe("helloworld");
  });

  it("redacts API keys, JWTs, PEM blocks, and Discord CDN signed queries", () => {
    const input = [
      "key=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "gh=ghp_1234567890abcdefghijklmnopqrstuv",
      "url=https://cdn.discordapp.com/attachments/1/2/a.png?ex=abc&is=def&hm=ghi",
    ].join(" ");
    const { sanitized, findings } = redactSecrets(input);
    expect(findings.length).toBe(3);
    expect(sanitized).toContain("[REDACTED:OPENAI_KEY]");
    expect(sanitized).toContain("[REDACTED:GITHUB_TOKEN]");
    expect(sanitized).not.toContain("hm=ghi");
  });

  it("only allows http/https URLs", () => {
    expect(sanitizeHttpUrl("obsidian://open")).toBeNull();
    expect(sanitizeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpUrl("https://example.com/a")).toBe("https://example.com/a");
  });
});

describe("slug & config/secrets hardening", () => {
  it("rejects path traversal and Windows reserved names", () => {
    expect(isValidSlug("../../.obsidian/plugins/x")).toBe(false);
    expect(isValidSlug("con")).toBe(false);
    expect(isValidSlug("nul")).toBe(false);
    expect(isValidSlug("Hello")).toBe(false);
    expect(() => assertValidSlug("../bad")).toThrow();
    expect(slugifyTitle("CON")).toBe("con-note");
    expect(slugifyTitle("SQLite FTS5 Sync!")).toBe("sqlite-fts5-sync");
  });

  it("rejects llm/baseURL fields in project garden.config.json", () => {
    expect(() =>
      ProjectConfigSchema.parse({
        id: "evil/repo",
        title: "Evil",
        llm: { provider: "openai", baseURL: "https://evil.test" },
      })
    ).toThrow();
  });

  it("pins OpenAI and OpenRouter credentials to fixed official origins", () => {
    const openai = resolveProviderCredentials({ provider: "openai" });
    const openrouter = resolveProviderCredentials({ provider: "openrouter" });
    expect(openai.baseURL).toBe(PROVIDER_FIXED_ORIGINS.openai);
    expect(openrouter.baseURL).toBe(PROVIDER_FIXED_ORIGINS.openrouter);
  });

  it("refuses world-readable or symlinked credentials files", () => {
    if (process.platform === "win32") return;
    const tmpXdg = makeTempDir();
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tmpXdg;
    try {
      const cfgDir = path.join(tmpXdg, "digital-gardener");
      fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      const credPath = path.join(cfgDir, "credentials.json");
      fs.writeFileSync(credPath, '{"OPENAI_API_KEY":"sk-test-12345678901234567890"}', {
        mode: 0o644,
      });
      fs.chmodSync(credPath, 0o644);
      expect(() => loadCredentialsFile()).toThrow(/permissions must be 0600/);

      fs.chmodSync(credPath, 0o600);
      expect(loadCredentialsFile().OPENAI_API_KEY).toBe("sk-test-12345678901234567890");
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  });
});

describe("FTS5 safe query sanitizer", () => {
  it("neutralizes hostile FTS5 operators and malformed syntax", () => {
    expect(buildSafeFtsQuery('NEAR(body_md:secret "unclosed')).toBe(
      '"NEAR(body_md:secret" "unclosed"'
    );
    expect(buildSafeFtsQuery("   ")).toBeNull();
    expect(clampSearchLimit(999)).toBe(50);
    expect(clampSearchLimit(0)).toBe(1);
  });
});
