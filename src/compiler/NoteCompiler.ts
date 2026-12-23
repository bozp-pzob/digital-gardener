import crypto from "node:crypto";
import { z } from "zod";
import type { Logger } from "../cli/logger.js";
import { sanitizeHttpUrl, sanitizeSingleLineText } from "../core/sanitizer.js";
import { allocateUniqueSlug, assertValidSlug, slugifyTitle } from "../core/slug.js";
import type { NoteClaim, Visibility } from "../core/types.js";
import type { GardenStorage } from "../storage/GardenStorage.js";
import { renderNoteMarkdown } from "../storage/noteRenderer.js";
import { estimateModelCostUsd, type LlmJsonClient } from "./OpenAICompatClient.js";
import { matchVerifiedSpan } from "./spanMatcher.js";

const CitationProposalSchema = z.object({
  itemRevisionId: z.string().min(1),
  quoteExcerpt: z.string().min(1).max(600),
});

const NewClaimProposalSchema = z.object({
  text: z.string().min(5).max(500),
  citations: z.array(CitationProposalSchema).min(1).max(5),
});

export const CompilerProposalSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("CREATE_NOTE"),
    slug: z.string().min(1).max(100),
    title: z.string().min(1).max(160),
    tags: z.array(z.string().min(1).max(40)).max(12).default([]),
    newClaims: z.array(NewClaimProposalSchema).min(1).max(12),
    links: z.array(z.string().min(1).max(100)).max(20).default([]),
  }),
  z.object({
    action: z.literal("UPDATE_NOTE"),
    targetNoteId: z.string().min(1),
    expectedVersion: z.number().int().positive(),
    title: z.string().min(1).max(160).optional(),
    tags: z.array(z.string().min(1).max(40)).max(12).optional(),
    keepClaimIds: z.array(z.string().min(1)),
    removeClaimIds: z.array(z.string().min(1)).default([]),
    newClaims: z.array(NewClaimProposalSchema).max(12).default([]),
    links: z.array(z.string().min(1).max(100)).max(20).default([]),
  }),
  z.object({
    action: z.literal("SKIP_NOISE"),
    reason: z.string().min(1).max(300),
  }),
]);

export type CompilerProposal = z.infer<typeof CompilerProposalSchema>;

export interface CompileOptions {
  dryRun?: boolean;
  maxRequests?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  allowUnknownCost?: boolean;
  retryQuarantined?: boolean;
  leaseSeconds?: number;
}

export interface CompileSummary {
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  quarantined: number;
  clippingsAbsorbed: number;
  requestsUsed: number;
  tokensUsed: number;
  estimatedCostUsd: number;
  dryRunProposals: Array<{ itemRevisionId: string; proposal: CompilerProposal }>;
}

interface UncompiledRevisionRow {
  id: string;
  item_id: string;
  title: string;
  sanitized_text: string;
  url: string | null;
  visibility: Visibility;
}

interface CandidateNote {
  id: string;
  slug: string;
  title: string;
  version: number;
  tags: string[];
  claims: NoteClaim[];
}

const MAX_REPAIR_RETRIES = 2;
const MAX_SOURCE_CHARS_FOR_LLM = 8_000;
const MAX_COMPLETION_TOKENS_PER_CALL = 2_048;

const SYSTEM_PROMPT = `You compile harvested articles/releases into concise, citation-grounded evergreen Markdown notes.
Return ONLY a strict JSON object matching one of three actions:
1. CREATE_NOTE: { "action": "CREATE_NOTE", "slug": "kebab-case-slug", "title": "...", "tags": ["..."], "newClaims": [{ "text": "...", "citations": [{ "itemRevisionId": "<exact id>", "quoteExcerpt": "<exact verbatim substring from source>" }] }], "links": [] }
2. UPDATE_NOTE: { "action": "UPDATE_NOTE", "targetNoteId": "<exact uuid>", "expectedVersion": <exact integer>, "title": "...", "tags": ["..."], "keepClaimIds": ["<all kept existing claimIds>"], "removeClaimIds": ["<all removed existing claimIds>"], "newClaims": [...], "links": [] }
3. SKIP_NOISE: { "action": "SKIP_NOISE", "reason": "..." }

Hard rules:
- If a candidate evergreen note covers the same topic, prefer UPDATE_NOTE to merge new knowledge instead of creating a duplicate note.
- On UPDATE_NOTE, keepClaimIds and removeClaimIds MUST be disjoint and cover EVERY existing claimId of the target note.
- Every claim in newClaims MUST cite at least one verbatim quoteExcerpt (>= 10 chars) copied EXACTLY from the provided source text.
- Keep claims short, factual, single-sentence, and free of fluff.`;

export class NoteCompiler {
  private readonly storage: GardenStorage;
  private readonly llm: LlmJsonClient;
  private readonly logger?: Logger;

  constructor(options: { storage: GardenStorage; llm: LlmJsonClient; logger?: Logger }) {
    this.storage = options.storage;
    this.llm = options.llm;
    this.logger = options.logger;
  }

  public async compilePending(options: CompileOptions = {}): Promise<CompileSummary> {
    const dryRun = options.dryRun ?? false;
    const maxRequests = Math.max(1, options.maxRequests ?? 25);
    const maxTokens = Math.max(1_000, options.maxTokens ?? 100_000);
    const maxCostUsd = Math.max(0.01, options.maxCostUsd ?? 1.0);
    const leaseSeconds = options.leaseSeconds ?? 120;
    const leaseOwner = `run-${crypto.randomUUID()}`;

    const summary: CompileSummary = {
      processed: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      quarantined: 0,
      clippingsAbsorbed: 0,
      requestsUsed: 0,
      tokensUsed: 0,
      estimatedCostUsd: 0,
      dryRunProposals: [],
    };

    // Fail closed BEFORE dispatching any request if hosted model pricing is unknown
    const probeCost = estimateModelCostUsd(this.llm.model, this.llm.isLocal, 1000, 1000);
    if (probeCost === null && !this.llm.isLocal && !options.allowUnknownCost) {
      throw new Error(
        `Model "${this.llm.model}" has unknown pricing; pass --allow-unknown-cost or use a local/priced model.`
      );
    }

    // Recover expired leases from any prior crashed runs first (skipped on dry-run)
    if (!dryRun) {
      await this.storage.recoverExpiredLeases();
      if (options.retryQuarantined) {
        await this.markQuarantinedForRetry();
      }
    }

    const pendingRevisions = await this.fetchUncompiledRevisions(
      maxRequests,
      Boolean(options.retryQuarantined && dryRun)
    );

    for (const rev of pendingRevisions) {
      if (
        summary.requestsUsed >= maxRequests ||
        summary.tokensUsed >= maxTokens ||
        summary.estimatedCostUsd >= maxCostUsd
      ) {
        this.logger?.warn("Budget limit reached — stopping compilation run.");
        break;
      }

      const opId = crypto.randomUUID();
      if (!dryRun) {
        const claimed = await this.tryClaimRevision(rev.id, opId, leaseOwner, leaseSeconds);
        if (!claimed) continue;
      }

      try {
        const candidates = await this.findCandidateEvergreenNotes(
          rev.title,
          rev.sanitized_text,
          rev.visibility
        );
        const proposalResult = await this.requestVerifiedProposal({
          rev,
          candidates,
          summary,
          maxRequests,
          maxTokens,
          maxCostUsd,
          allowUnknownCost: options.allowUnknownCost ?? false,
        });

        if (proposalResult.outcome === "budget_exhausted") {
          this.logger?.warn(`${proposalResult.error} — releasing claim and stopping run.`);
          if (!dryRun) {
            await this.completeOp(opId, leaseOwner, {
              action: "PENDING",
              status: "abandoned",
              targetNoteId: null,
              promptTokens: proposalResult.promptTokens,
              completionTokens: proposalResult.completionTokens,
              errorText: proposalResult.error,
            });
          }
          break;
        }

        if (proposalResult.outcome === "verification_failed") {
          summary.quarantined += 1;
          summary.processed += 1;
          if (!dryRun) {
            await this.completeOp(opId, leaseOwner, {
              action: "QUARANTINED",
              status: "quarantined",
              targetNoteId: null,
              promptTokens: proposalResult.promptTokens,
              completionTokens: proposalResult.completionTokens,
              errorText: proposalResult.error,
            });
          }
          continue;
        }

        const { proposal, verifiedCitations, promptTokens, completionTokens } = proposalResult;

        if (dryRun) {
          summary.dryRunProposals.push({ itemRevisionId: rev.id, proposal });
          summary.processed += 1;
          if (proposal.action === "CREATE_NOTE") summary.created += 1;
          else if (proposal.action === "UPDATE_NOTE") summary.updated += 1;
          else summary.skipped += 1;
          continue;
        }

        if (proposal.action === "SKIP_NOISE") {
          await this.completeOp(opId, leaseOwner, {
            action: "SKIP_NOISE",
            status: "skipped",
            targetNoteId: null,
            promptTokens,
            completionTokens,
            errorText: proposal.reason,
          });
          summary.skipped += 1;
          summary.processed += 1;
          continue;
        }

        const applied = await this.applyVerifiedProposalTx({
          opId,
          leaseOwner,
          rev,
          proposal,
          verifiedCitations,
          promptTokens,
          completionTokens,
        });

        if (applied.stale) {
          this.logger?.warn(`Abandoning stale compiler result for revision ${rev.id} (newer revision harvested).`);
          continue;
        }

        if (proposal.action === "CREATE_NOTE") summary.created += 1;
        else summary.updated += 1;
        summary.clippingsAbsorbed += applied.clippingsAbsorbed;
        summary.processed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger?.error(`Compiler error on revision ${rev.id}: ${msg}`);
        if (!dryRun) {
          await this.completeOp(opId, leaseOwner, {
            action: "QUARANTINED",
            status: "quarantined",
            targetNoteId: null,
            promptTokens: 0,
            completionTokens: 0,
            errorText: msg,
          });
        }
        summary.quarantined += 1;
        summary.processed += 1;
      }
    }

    return summary;
  }

  private async markQuarantinedForRetry(): Promise<void> {
    const db = this.storage.getRawDbForTesting();
    const now = Math.floor(Date.now() / 1000);
    await db.run(
      "UPDATE cultivation_ops SET status = 'superseded_retry', updated_at = ? WHERE status = 'quarantined'",
      now
    );
  }

  private async fetchUncompiledRevisions(
    limit: number,
    includeQuarantinedForDryRun: boolean
  ): Promise<UncompiledRevisionRow[]> {
    const db = this.storage.getRawDbForTesting();
    const blockedStatuses = includeQuarantinedForDryRun
      ? "('in_progress', 'applied', 'skipped')"
      : "('in_progress', 'applied', 'skipped', 'quarantined')";

    return db.all<UncompiledRevisionRow[]>(
      `SELECT ir.id, ir.item_id, ir.title, ir.sanitized_text, i.url, s.visibility
       FROM item_revisions ir
       JOIN items i ON i.id = ir.item_id
       JOIN sources s ON s.id = i.source_id
       WHERE i.current_revision_id = ir.id
         AND s.archived_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM cultivation_ops co
           WHERE co.item_revision_id = ir.id
             AND co.status IN ${blockedStatuses}
         )
       ORDER BY ir.fetched_at ASC, ir.rowid ASC
       LIMIT ?`,
      limit
    );
  }

  private async tryClaimRevision(
    itemRevisionId: string,
    opId: string,
    leaseOwner: string,
    leaseSeconds: number
  ): Promise<boolean> {
    const db = this.storage.getRawDbForTesting();
    const now = Math.floor(Date.now() / 1000);
    try {
      await db.run(
        `INSERT INTO cultivation_ops (
           op_id, item_revision_id, action, target_note_id, model,
           prompt_tokens, completion_tokens, lease_owner, lease_expires_at,
           status, error_text, created_at, updated_at
         ) VALUES (?, ?, 'PENDING', NULL, ?, 0, 0, ?, ?, 'in_progress', NULL, ?, ?)`,
        opId,
        itemRevisionId,
        this.llm.model,
        leaseOwner,
        now + leaseSeconds,
        now,
        now
      );
      return true;
    } catch {
      return false;
    }
  }

  private async findCandidateEvergreenNotes(
    title: string,
    sanitizedText: string,
    sourceVisibility: Visibility
  ): Promise<CandidateNote[]> {
    const querySeed = `${title} ${sanitizedText.slice(0, 200)}`;
    const hits = await this.storage.search(querySeed, { scope: "notes", limit: 12 });
    const db = this.storage.getRawDbForTesting();
    const candidates: CandidateNote[] = [];

    for (const hit of hits) {
      if (hit.kind !== "evergreen") continue;
      const note = await this.storage.getNoteBySlugOrId(hit.id);
      if (!note || note.kind !== "evergreen") continue;
      // Never expose private notes to the LLM when compiling a public source
      if (sourceVisibility === "public" && note.visibility !== "public") continue;
      const revRow = await db.get<{ claims_json: string }>(
        "SELECT claims_json FROM note_revisions WHERE note_id = ? AND version = ?",
        note.id,
        note.version
      );
      const claims = JSON.parse(revRow?.claims_json ?? "[]") as NoteClaim[];
      candidates.push({
        id: note.id,
        slug: note.slug,
        title: note.title,
        version: note.version,
        tags: note.tags,
        claims,
      });
      if (candidates.length >= 5) break;
    }

    // Fallback to recent evergreen notes (strictly respecting source visibility!)
    if (candidates.length === 0) {
      const recent = await this.storage.listNotes({
        visibility: sourceVisibility === "public" ? "public" : undefined,
        limit: 10,
      });
      for (const note of recent) {
        if (note.kind !== "evergreen") continue;
        const revRow = await db.get<{ claims_json: string }>(
          "SELECT claims_json FROM note_revisions WHERE note_id = ? AND version = ?",
          note.id,
          note.version
        );
        candidates.push({
          id: note.id,
          slug: note.slug,
          title: note.title,
          version: note.version,
          tags: note.tags,
          claims: JSON.parse(revRow?.claims_json ?? "[]") as NoteClaim[],
        });
        if (candidates.length >= 5) break;
      }
    }

    return candidates;
  }

  private async requestVerifiedProposal(params: {
    rev: UncompiledRevisionRow;
    candidates: CandidateNote[];
    summary: CompileSummary;
    maxRequests: number;
    maxTokens: number;
    maxCostUsd: number;
    allowUnknownCost: boolean;
  }): Promise<
    | {
        outcome: "ok";
        proposal: CompilerProposal;
        verifiedCitations: Map<number, Array<{ itemRevisionId: string; quoteExcerpt: string; spanStart: number; spanEnd: number }>>;
        promptTokens: number;
        completionTokens: number;
      }
    | { outcome: "budget_exhausted"; error: string; promptTokens: number; completionTokens: number }
    | { outcome: "verification_failed"; error: string; promptTokens: number; completionTokens: number }
  > {
    const truncatedText = params.rev.sanitized_text.slice(0, MAX_SOURCE_CHARS_FOR_LLM);
    const basePrompt = JSON.stringify(
      {
        source: {
          itemRevisionId: params.rev.id,
          title: params.rev.title,
          url: params.rev.url,
          text: truncatedText,
        },
        candidateEvergreenNotes: params.candidates,
      },
      null,
      2
    );

    let lastError = "Unknown validation error";
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let userPrompt = basePrompt;

    for (let attempt = 0; attempt <= MAX_REPAIR_RETRIES; attempt += 1) {
      // Pre-flight budget reservation BEFORE every outbound attempt (including repair retries)
      if (params.summary.requestsUsed >= params.maxRequests) {
        return {
          outcome: "budget_exhausted",
          error: `Max requests budget (${params.maxRequests}) exhausted`,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
        };
      }
      const estimatedInputTokens = Math.ceil((SYSTEM_PROMPT.length + userPrompt.length) / 4);
      const worstCaseTokens = estimatedInputTokens + MAX_COMPLETION_TOKENS_PER_CALL;
      if (params.summary.tokensUsed + worstCaseTokens > params.maxTokens) {
        return {
          outcome: "budget_exhausted",
          error: `Max tokens budget (${params.maxTokens}) would be exceeded`,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
        };
      }

      const worstCaseCost = estimateModelCostUsd(
        this.llm.model,
        this.llm.isLocal,
        estimatedInputTokens,
        MAX_COMPLETION_TOKENS_PER_CALL
      );
      if (worstCaseCost === null) {
        if (!this.llm.isLocal && !params.allowUnknownCost) {
          return {
            outcome: "budget_exhausted",
            error: `Model "${this.llm.model}" has unknown pricing; pass --allow-unknown-cost or use a local/priced model.`,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
          };
        }
      } else if (params.summary.estimatedCostUsd + worstCaseCost > params.maxCostUsd) {
        return {
          outcome: "budget_exhausted",
          error: `Max cost budget ($${params.maxCostUsd.toFixed(2)}) would be exceeded`,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
        };
      }

      params.summary.requestsUsed += 1;
      const result = await this.llm.completeJson(SYSTEM_PROMPT, userPrompt, {
        maxCompletionTokens: MAX_COMPLETION_TOKENS_PER_CALL,
      });
      totalPromptTokens += result.promptTokens;
      totalCompletionTokens += result.completionTokens;
      params.summary.tokensUsed += result.promptTokens + result.completionTokens;

      if (result.estimatedCostUsd !== null) {
        params.summary.estimatedCostUsd += result.estimatedCostUsd;
        if (params.summary.estimatedCostUsd > params.maxCostUsd) {
          return {
            outcome: "budget_exhausted",
            error: `Max cost budget ($${params.maxCostUsd.toFixed(2)}) exceeded`,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
          };
        }
      }

      try {
        const parsedJson = JSON.parse(result.content) as unknown;
        const proposal = CompilerProposalSchema.parse(parsedJson);
        const verifiedCitations = this.verifyProposalDeterministically(
          proposal,
          params.rev,
          params.candidates
        );
        return {
          outcome: "ok",
          proposal,
          verifiedCitations,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        userPrompt = `${basePrompt}\n\nYour previous JSON failed deterministic verification:\n${lastError}\nFix the JSON and strictly satisfy every rule.`;
      }
    }

    return {
      outcome: "verification_failed",
      error: `Failed verification after ${MAX_REPAIR_RETRIES + 1} attempts: ${lastError}`,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
    };
  }

  private verifyProposalDeterministically(
    proposal: CompilerProposal,
    rev: UncompiledRevisionRow,
    candidates: CandidateNote[]
  ): Map<
    number,
    Array<{ itemRevisionId: string; quoteExcerpt: string; spanStart: number; spanEnd: number }>
  > {
    const verifiedMap = new Map<
      number,
      Array<{ itemRevisionId: string; quoteExcerpt: string; spanStart: number; spanEnd: number }>
    >();

    if (proposal.action === "SKIP_NOISE") {
      return verifiedMap;
    }

    if (proposal.action === "UPDATE_NOTE") {
      const target = candidates.find((c) => c.id === proposal.targetNoteId);
      if (!target) {
        throw new Error(`UPDATE_NOTE targetNoteId "${proposal.targetNoteId}" was not in candidate set.`);
      }
      if (proposal.expectedVersion !== target.version) {
        throw new Error(
          `UPDATE_NOTE expectedVersion ${proposal.expectedVersion} does not match candidate version ${target.version}.`
        );
      }

      // Enforce disjoint, exhaustive partition of existing claimIds (prevents silent claim loss)
      const existingIds = new Set(target.claims.map((c) => c.claimId));
      const keepSet = new Set(proposal.keepClaimIds);
      const removeSet = new Set(proposal.removeClaimIds);

      if (keepSet.size !== proposal.keepClaimIds.length || removeSet.size !== proposal.removeClaimIds.length) {
        throw new Error("keepClaimIds and removeClaimIds must not contain duplicates.");
      }
      for (const id of keepSet) {
        if (removeSet.has(id)) {
          throw new Error(`Claim "${id}" appears in both keepClaimIds and removeClaimIds.`);
        }
        if (!existingIds.has(id)) {
          throw new Error(`keepClaimIds contains unknown claim "${id}".`);
        }
      }
      for (const id of removeSet) {
        if (!existingIds.has(id)) {
          throw new Error(`removeClaimIds contains unknown claim "${id}".`);
        }
      }
      for (const id of existingIds) {
        if (!keepSet.has(id) && !removeSet.has(id)) {
          throw new Error(`Existing claim "${id}" was omitted from keepClaimIds/removeClaimIds.`);
        }
      }
      if (keepSet.size === 0 && proposal.newClaims.length === 0) {
        throw new Error("UPDATE_NOTE must leave at least one claim.");
      }
    }

    // Deterministically verify every new claim's citation against the exact stored item_revision text
    const newClaims = proposal.newClaims;
    for (let i = 0; i < newClaims.length; i += 1) {
      const claim = newClaims[i]!;
      const verifiedForClaim: Array<{
        itemRevisionId: string;
        quoteExcerpt: string;
        spanStart: number;
        spanEnd: number;
      }> = [];

      const seenSpanKeys = new Set<string>();
      for (const cit of claim.citations) {
        if (cit.itemRevisionId !== rev.id) {
          throw new Error(
            `Citation references unknown itemRevisionId "${cit.itemRevisionId}" (expected "${rev.id}").`
          );
        }
        const matched = matchVerifiedSpan(rev.sanitized_text, cit.quoteExcerpt);
        if (!matched) {
          throw new Error(
            `Citation quoteExcerpt did not match source text verbatim: "${cit.quoteExcerpt.slice(0, 80)}"`
          );
        }
        // Deduplicate verified spans per claim so identical/whitespace-variant quotes never hit SQLite UNIQUE constraint
        const spanKey = `${rev.id}:${matched.spanStart}:${matched.spanEnd}`;
        if (seenSpanKeys.has(spanKey)) continue;
        seenSpanKeys.add(spanKey);
        verifiedForClaim.push({
          itemRevisionId: rev.id,
          quoteExcerpt: matched.matchedText,
          spanStart: matched.spanStart,
          spanEnd: matched.spanEnd,
        });
      }

      if (verifiedForClaim.length === 0) {
        throw new Error(`Claim ${i} has no verified citations.`);
      }
      verifiedMap.set(i, verifiedForClaim);
    }

    return verifiedMap;
  }

  private async applyVerifiedProposalTx(params: {
    opId: string;
    leaseOwner: string;
    rev: UncompiledRevisionRow;
    proposal: Extract<CompilerProposal, { action: "CREATE_NOTE" | "UPDATE_NOTE" }>;
    verifiedCitations: Map<
      number,
      Array<{ itemRevisionId: string; quoteExcerpt: string; spanStart: number; spanEnd: number }>
    >;
    promptTokens: number;
    completionTokens: number;
  }): Promise<{ noteId: string; clippingsAbsorbed: number; stale: boolean }> {
    const db = this.storage.getRawDbForTesting();
    const now = Math.floor(Date.now() / 1000);

    await db.exec("BEGIN IMMEDIATE;");
    try {
      // Verify we still hold the active lease before mutating any notes
      const leaseCheck = await db.get<{ op_id: string }>(
        "SELECT op_id FROM cultivation_ops WHERE op_id = ? AND lease_owner = ? AND status = 'in_progress'",
        params.opId,
        params.leaseOwner
      );
      if (!leaseCheck) {
        throw new Error("Lost compiler lease before commit.");
      }

      // Verify item revision is STILL current, source is STILL active, and re-read current visibility!
      const liveItem = await db.get<{
        current_revision_id: string | null;
        archived_at: number | null;
        visibility: Visibility;
      }>(
        `SELECT i.current_revision_id, s.archived_at, s.visibility
         FROM items i
         JOIN sources s ON s.id = i.source_id
         WHERE i.id = ?`,
        params.rev.item_id
      );

      if (!liveItem || liveItem.archived_at !== null || liveItem.current_revision_id !== params.rev.id) {
        await db.run(
          `UPDATE cultivation_ops
           SET action = 'PENDING', status = 'abandoned', prompt_tokens = ?, completion_tokens = ?,
               error_text = 'Item revision superseded or source archived before commit', updated_at = ?
           WHERE op_id = ? AND lease_owner = ? AND status = 'in_progress'`,
          params.promptTokens,
          params.completionTokens,
          now,
          params.opId,
          params.leaseOwner
        );
        await db.exec("COMMIT;");
        return { noteId: "", clippingsAbsorbed: 0, stale: true };
      }

      const currentVisibility: Visibility =
        liveItem.visibility === "private" || params.rev.visibility === "private"
          ? "private"
          : "public";

      let noteId: string;
      let slug: string;
      let title: string;
      let tags: string[];
      let nextVersion: number;
      let visibility: Visibility;
      let expectedPrevHash: string | null;
      let previousSlug: string | null = null;
      let previousExpectedHash: string | null = null;

      const finalClaims: Array<{
        claimId: string;
        text: string;
        citations: Array<{
          itemRevisionId: string;
          sourceUrl: string | null;
          quoteExcerpt: string;
          spanStart: number;
          spanEnd: number;
        }>;
      }> = [];

      // Absorb active clipping for this source item FIRST (so CREATE_NOTE can cleanly claim the slug if desired)
      const absorbedClippings = await db.all<any[]>(
        `SELECT * FROM notes
         WHERE kind = 'clipping' AND source_item_id = ? AND deleted_at IS NULL`,
        params.rev.item_id
      );

      const absorbedClipBySlug = new Map<string, any>();
      for (const clip of absorbedClippings) {
        absorbedClipBySlug.set(clip.slug, clip);
        await db.run("UPDATE notes SET deleted_at = ?, updated_at = ? WHERE id = ?", now, now, clip.id);
        await db.run(
          "UPDATE projection_outbox SET status = 'superseded', updated_at = ? WHERE note_id = ? AND status = 'proposal_written'",
          now,
          clip.id
        );
        await db.run(
          `INSERT INTO projection_outbox (
             note_id, note_version, op, target_slug, previous_slug,
             expected_prev_hash, previous_expected_hash, desired_hash,
             status, error_text, created_at, updated_at
           ) VALUES (?, ?, 'delete', ?, NULL, ?, NULL, NULL, 'pending', NULL, ?, ?)`,
          clip.id,
          clip.version,
          clip.slug,
          clip.last_projected_hash ?? null,
          now,
          now
        );
      }

      if (params.proposal.action === "CREATE_NOTE") {
        noteId = crypto.randomUUID();
        title = sanitizeSingleLineText(params.proposal.title) || params.rev.title;
        const requestedBase = slugifyTitle(params.proposal.slug || title);
        slug = await allocateUniqueSlug(requestedBase, async (candidate) => {
          const found = await db.get<{ id: string }>(
            "SELECT id FROM notes WHERE slug = ? AND deleted_at IS NULL",
            candidate
          );
          return Boolean(found);
        });
        assertValidSlug(slug);
        tags = params.proposal.tags
          .map((t) => sanitizeSingleLineText(t).toLowerCase())
          .filter(Boolean);
        nextVersion = 1;
        visibility = currentVisibility;
        // If reusing the absorbed clipping's slug, transfer its last_projected_hash so untouched clipping isn't flagged as a human edit!
        const reusedClip = absorbedClipBySlug.get(slug);
        expectedPrevHash = reusedClip?.last_projected_hash ?? null;
      } else {
        const target = await db.get<any>(
          "SELECT * FROM notes WHERE id = ? AND deleted_at IS NULL",
          params.proposal.targetNoteId
        );
        if (!target || target.version !== params.proposal.expectedVersion) {
          throw new Error(
            `Optimistic concurrency conflict on note ${params.proposal.targetNoteId} (expected v${params.proposal.expectedVersion})`
          );
        }

        noteId = target.id;
        slug = target.slug;
        title = params.proposal.title
          ? sanitizeSingleLineText(params.proposal.title) || target.title
          : target.title;
        tags = params.proposal.tags
          ? params.proposal.tags.map((t) => sanitizeSingleLineText(t).toLowerCase()).filter(Boolean)
          : String(target.tags_text || "")
              .split(/\s+/)
              .filter(Boolean);
        nextVersion = target.version + 1;
        visibility =
          target.visibility === "private" || currentVisibility === "private"
            ? "private"
            : "public";
        expectedPrevHash = target.last_projected_hash ?? null;
        previousSlug =
          target.last_projected_slug && target.last_projected_slug !== slug
            ? target.last_projected_slug
            : null;
        previousExpectedHash = previousSlug ? target.last_projected_hash ?? null : null;

        // Preserve kept claims AND their exact historical citations verbatim!
        const prevRev = await db.get<{ claims_json: string }>(
          "SELECT claims_json FROM note_revisions WHERE note_id = ? AND version = ?",
          target.id,
          target.version
        );
        const prevClaims = JSON.parse(prevRev?.claims_json ?? "[]") as NoteClaim[];
        const prevCitations = await db.all<any[]>(
          "SELECT * FROM note_citations WHERE note_id = ? AND note_version = ? ORDER BY id ASC",
          target.id,
          target.version
        );

        const keepSet = new Set(params.proposal.keepClaimIds);
        for (const pc of prevClaims) {
          if (!keepSet.has(pc.claimId)) continue;
          const cits = prevCitations
            .filter((c) => c.claim_id === pc.claimId)
            .map((c) => ({
              itemRevisionId: c.item_revision_id,
              sourceUrl: c.source_url ?? null,
              quoteExcerpt: c.quote_excerpt,
              spanStart: c.span_start,
              spanEnd: c.span_end,
            }));
          if (cits.length === 0) {
            throw new Error(`Historical claim "${pc.claimId}" has no stored citations.`);
          }
          finalClaims.push({
            claimId: pc.claimId,
            text: pc.text,
            citations: cits,
          });
        }
      }

      // Append newly verified claims
      for (let i = 0; i < params.proposal.newClaims.length; i += 1) {
        const nc = params.proposal.newClaims[i]!;
        const verifiedCits = params.verifiedCitations.get(i) ?? [];
        finalClaims.push({
          claimId: `claim-${crypto.randomUUID().slice(0, 8)}`,
          text: sanitizeSingleLineText(nc.text),
          citations: verifiedCits.map((vc) => ({
            itemRevisionId: vc.itemRevisionId,
            sourceUrl: sanitizeHttpUrl(params.rev.url),
            quoteExcerpt: vc.quoteExcerpt,
            spanStart: vc.spanStart,
            spanEnd: vc.spanEnd,
          })),
        });
      }

      // Resolve validated related note links (strictly respecting visibility!)
      const linkedNoteIds: string[] = [];
      const relatedSlugs: string[] = [];
      for (const rawLink of params.proposal.links) {
        const cleanSlug = slugifyTitle(rawLink);
        if (cleanSlug === slug) continue;
        const linked = await db.get<{ id: string; slug: string; visibility: Visibility }>(
          "SELECT id, slug, visibility FROM notes WHERE slug = ? AND deleted_at IS NULL",
          cleanSlug
        );
        if (linked) {
          if (visibility === "public" && linked.visibility !== "public") continue;
          linkedNoteIds.push(linked.id);
          relatedSlugs.push(linked.slug);
        }
      }

      const tagsText = Array.from(new Set(tags)).join(" ");
      const { markdown, sha256 } = renderNoteMarkdown({
        id: noteId,
        slug,
        title,
        kind: "evergreen",
        version: nextVersion,
        updatedAt: now,
        tags,
        claims: finalClaims.map((c) => ({
          text: c.text,
          citations: c.citations.map((cit) => ({
            quoteExcerpt: cit.quoteExcerpt,
            sourceUrl: cit.sourceUrl,
          })),
        })),
        relatedSlugs,
      });

      const claimsJson = JSON.stringify(
        finalClaims.map((c) => ({ claimId: c.claimId, text: c.text }) satisfies NoteClaim)
      );

      if (params.proposal.action === "CREATE_NOTE") {
        await db.run(
          `INSERT INTO notes (
             id, kind, visibility, source_item_id, slug, title, tags_text, body_md,
             version, last_projected_hash, last_projected_slug,
             acknowledged_disk_hash, acknowledged_note_version, deleted_at, created_at, updated_at
           ) VALUES (?, 'evergreen', ?, NULL, ?, ?, ?, ?, 1, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
          noteId,
          visibility,
          slug,
          title,
          tagsText,
          markdown,
          now,
          now
        );
      } else {
        const upd = await db.run(
          `UPDATE notes
           SET title = ?, tags_text = ?, body_md = ?, version = ?, visibility = ?, updated_at = ?
           WHERE id = ? AND version = ? AND deleted_at IS NULL`,
          title,
          tagsText,
          markdown,
          nextVersion,
          visibility,
          now,
          noteId,
          params.proposal.expectedVersion
        );
        if ((upd.changes ?? 0) !== 1) {
          throw new Error("Optimistic concurrency update failed.");
        }
      }

      await db.run(
        `INSERT INTO note_revisions (id, note_id, version, kind, slug, title, tags_text, body_md, claims_json, op_id, created_at)
         VALUES (?, ?, ?, 'evergreen', ?, ?, ?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        noteId,
        nextVersion,
        slug,
        title,
        tagsText,
        markdown,
        claimsJson,
        params.opId,
        now
      );

      for (const claim of finalClaims) {
        for (const cit of claim.citations) {
          await db.run(
            `INSERT INTO note_citations (note_id, note_version, claim_id, item_revision_id, source_url, quote_excerpt, span_start, span_end)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            noteId,
            nextVersion,
            claim.claimId,
            cit.itemRevisionId,
            cit.sourceUrl,
            cit.quoteExcerpt,
            cit.spanStart,
            cit.spanEnd
          );
        }
      }

      for (const targetLinkedId of Array.from(new Set(linkedNoteIds))) {
        await db.run(
          `INSERT INTO note_edges (from_note_id, note_version, to_note_id, relation, created_at)
           VALUES (?, ?, ?, 'links_to', ?)`,
          noteId,
          nextVersion,
          targetLinkedId,
          now
        );
      }

      await db.run(
        "UPDATE projection_outbox SET status = 'superseded', updated_at = ? WHERE note_id = ? AND status = 'proposal_written'",
        now,
        noteId
      );

      await db.run(
        `INSERT INTO projection_outbox (
           note_id, note_version, op, target_slug, previous_slug,
           expected_prev_hash, previous_expected_hash, desired_hash,
           status, error_text, created_at, updated_at
         ) VALUES (?, ?, 'upsert', ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
        noteId,
        nextVersion,
        slug,
        previousSlug,
        expectedPrevHash,
        previousExpectedHash,
        sha256,
        now,
        now
      );

      await db.run(
        `UPDATE cultivation_ops
         SET action = ?, target_note_id = ?, prompt_tokens = ?, completion_tokens = ?,
             status = 'applied', error_text = NULL, updated_at = ?
         WHERE op_id = ? AND lease_owner = ? AND status = 'in_progress'`,
        params.proposal.action,
        noteId,
        params.promptTokens,
        params.completionTokens,
        now,
        params.opId,
        params.leaseOwner
      );

      await db.exec("COMMIT;");
      return { noteId, clippingsAbsorbed: absorbedClippings.length, stale: false };
    } catch (err) {
      await db.exec("ROLLBACK;");
      throw err;
    }
  }

  private async completeOp(
    opId: string,
    leaseOwner: string,
    fields: {
      action: "PENDING" | "SKIP_NOISE" | "QUARANTINED";
      status: "abandoned" | "skipped" | "quarantined";
      targetNoteId: string | null;
      promptTokens: number;
      completionTokens: number;
      errorText: string | null;
    }
  ): Promise<void> {
    const db = this.storage.getRawDbForTesting();
    const now = Math.floor(Date.now() / 1000);
    await db.run(
      `UPDATE cultivation_ops
       SET action = ?, target_note_id = ?, prompt_tokens = ?, completion_tokens = ?,
           status = ?, error_text = ?, updated_at = ?
       WHERE op_id = ? AND lease_owner = ? AND status = 'in_progress'`,
      fields.action,
      fields.targetNoteId,
      fields.promptTokens,
      fields.completionTokens,
      fields.status,
      fields.errorText,
      now,
      opId,
      leaseOwner
    );
  }
}
