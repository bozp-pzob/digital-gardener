import OpenAI from "openai";
import { resolveProviderCredentials } from "../core/secrets.js";

export type LlmProviderName = "openai" | "openrouter" | "ollama" | "custom";

export interface LlmClientConfig {
  provider: LlmProviderName;
  model: string;
  customBaseURL?: string;
  timeoutMs?: number;
}

export interface LlmCompletionResult {
  content: string;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number | null;
}

export interface LlmJsonClient {
  readonly model: string;
  readonly provider: LlmProviderName;
  readonly isLocal: boolean;
  completeJson(
    systemPrompt: string,
    userPrompt: string,
    options?: { maxCompletionTokens?: number }
  ): Promise<LlmCompletionResult>;
}

// Conservative per-1M token pricing table for well-known hosted models (USD).
// Unknown models return null cost so `--max-cost-usd` fails closed unless local or explicitly allowed.
const MODEL_PRICING_PER_MILLION: Record<string, { input: number; output: number }> = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "openai/gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "openai/gpt-4o": { input: 2.5, output: 10.0 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "gpt-4.1-nano": { input: 0.1, output: 0.4 },
  "anthropic/claude-sonnet-4.5": { input: 3.0, output: 15.0 },
};

export function estimateModelCostUsd(
  model: string,
  isLocal: boolean,
  promptTokens: number,
  completionTokens: number
): number | null {
  if (isLocal) return 0;
  const pricing = MODEL_PRICING_PER_MILLION[model];
  if (!pricing) return null;
  return (promptTokens / 1_000_000) * pricing.input + (completionTokens / 1_000_000) * pricing.output;
}

/**
 * OpenAI-compatible structured JSON client.
 * - Always passes an explicit hard-coded `baseURL` for openai/openrouter (ignores OPENAI_BASE_URL, OPENAI_ORG_ID, OPENAI_PROJECT_ID).
 * - Separates local Ollama/LM Studio transport from untrusted source `safeFetch`.
 * - Never reads `.env` from the working directory.
 */
export class OpenAICompatClient implements LlmJsonClient {
  public readonly model: string;
  public readonly provider: LlmProviderName;
  public readonly isLocal: boolean;
  private readonly client: OpenAI;
  private readonly timeoutMs: number;

  constructor(config: LlmClientConfig) {
    this.provider = config.provider;
    this.model = config.model;
    this.timeoutMs = config.timeoutMs ?? 60_000;

    const creds = resolveProviderCredentials({
      provider: config.provider,
      customBaseURL: config.customBaseURL,
    });

    if (!creds.isLocal && !creds.apiKey) {
      const envHint =
        config.provider === "openai"
          ? "OPENAI_API_KEY"
          : config.provider === "openrouter"
            ? "OPENROUTER_API_KEY"
            : "DIGITAL_GARDENER_API_KEY";
      throw new Error(
        `Missing API key for provider "${config.provider}". Set ${envHint} or store it in ~/.config/digital-gardener/credentials.json (0600).`
      );
    }

    this.isLocal = creds.isLocal;

    // Explicitly override organization/project to null so ambient OPENAI_ORG_ID / OPENAI_PROJECT_ID / OPENAI_BASE_URL cannot hijack requests.
    this.client = new OpenAI({
      apiKey: creds.apiKey ?? "local",
      baseURL: creds.baseURL,
      organization: null,
      project: null,
      maxRetries: 0, // Retries are budgeted explicitly by NoteCompiler
      timeout: this.timeoutMs,
      defaultHeaders:
        config.provider === "openrouter"
          ? {
              "HTTP-Referer": "https://digitalgardener.io",
              "X-Title": "Digital Gardener",
            }
          : undefined,
    });
  }

  public async completeJson(
    systemPrompt: string,
    userPrompt: string,
    options?: { maxCompletionTokens?: number }
  ): Promise<LlmCompletionResult> {
    const response = await this.client.chat.completions.create({
      model: this.model,
      temperature: 0,
      max_tokens: options?.maxCompletionTokens ?? 2048,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    });

    const content = response.choices[0]?.message?.content ?? "";
    if (!content) {
      throw new Error("LLM returned empty response content");
    }

    const promptTokens = response.usage?.prompt_tokens ?? Math.ceil((systemPrompt.length + userPrompt.length) / 4);
    const completionTokens = response.usage?.completion_tokens ?? Math.ceil(content.length / 4);
    const estimatedCostUsd = estimateModelCostUsd(
      this.model,
      this.isLocal,
      promptTokens,
      completionTokens
    );

    return { content, promptTokens, completionTokens, estimatedCostUsd };
  }
}
