export type SourceType = "url" | "rss" | "github" | "legacy" | "local";
export type Visibility = "public" | "private";
export type NoteKind = "clipping" | "evergreen";

export interface SourceRecord {
  id: string;
  type: SourceType;
  canonicalKey: string;
  visibility: Visibility;
  name: string;
  config: Record<string, unknown>;
  cursor: string | null;
  cursorGeneration: number;
  lastFetchedAt: number | null;
  archivedAt: number | null;
  createdAt: number;
}

export interface HarvestedItem {
  externalId: string;
  url: string | null;
  title: string;
  text: string;
  publishedAt: number | null;
  metadata?: Record<string, unknown>;
}

export interface NoteClaim {
  claimId: string;
  text: string;
}

export interface NoteCitationRecord {
  claimId: string;
  itemRevisionId: string;
  sourceUrl: string | null;
  quoteExcerpt: string;
  spanStart: number;
  spanEnd: number;
}

export interface NoteRecord {
  id: string;
  kind: NoteKind;
  visibility: Visibility;
  sourceItemId: string | null;
  slug: string;
  title: string;
  tags: string[];
  bodyMd: string;
  version: number;
  lastProjectedHash: string | null;
  lastProjectedSlug: string | null;
  acknowledgedDiskHash: string | null;
  acknowledgedNoteVersion: number | null;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface OutboxRecord {
  id: number;
  noteId: string;
  noteVersion: number;
  op: "upsert" | "delete";
  targetSlug: string;
  previousSlug: string | null;
  expectedPrevHash: string | null;
  previousExpectedHash: string | null;
  desiredHash: string | null;
  status: "pending" | "applied" | "proposal_written" | "discarded" | "superseded" | "failed";
  errorText: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SearchHit {
  type: "note" | "item";
  id: string;
  slug?: string;
  kind?: NoteKind;
  title: string;
  snippet: string;
  sourceUrl?: string | null;
  updatedAt: number;
  rank: number;
}

export interface GardenStatus {
  sources: {
    total: number;
    active: number;
    byType: Record<SourceType, number>;
  };
  items: {
    total: number;
    revisions: number;
    uncompiledRevisions: number;
    quarantinedRevisions: number;
  };
  notes: {
    active: number;
    clippings: number;
    evergreen: number;
  };
  proposals: {
    pending: number;
  };
  outbox: {
    pending: number;
    failed: number;
  };
}
