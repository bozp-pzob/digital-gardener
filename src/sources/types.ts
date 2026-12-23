import type { Logger } from "../cli/logger.js";
import type { SafeFetch } from "../core/safeFetch.js";
import type { HarvestedItem, SourceType, Visibility } from "../core/types.js";

export interface SourceFetchResult {
  items: HarvestedItem[];
  nextCursor: string | null;
  detectedType?: SourceType;
  detectedName?: string;
  visibility?: Visibility;
  hintedFeedUrls?: string[];
}

export interface SourceAdapter<TParams = Record<string, unknown>> {
  readonly type: SourceType;
  fetch(ctx: {
    params: TParams;
    cursor: string | null;
    http: SafeFetch;
    allowHttp?: boolean;
    logger: Logger;
  }): Promise<SourceFetchResult>;
}
