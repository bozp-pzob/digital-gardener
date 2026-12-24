import type { SourceType } from "../core/types.js";
import { GitHubRepoSource } from "./GitHubRepoSource.js";
import { LocalFileSource } from "./LocalFileSource.js";
import { RssSource } from "./RssSource.js";
import type { SourceAdapter } from "./types.js";
import { WebUrlSource } from "./WebUrlSource.js";

/**
 * Unified source adapter registry so built-in and future plugin adapters share
 * one consistent harvest contract.
 */
export class SourceRegistry {
  private readonly adapters = new Map<SourceType, SourceAdapter<any>>();

  constructor(initialAdapters: Array<SourceAdapter<any>> = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  public register<TParams>(adapter: SourceAdapter<TParams>): void {
    this.adapters.set(adapter.type, adapter);
  }

  public get(type: SourceType): SourceAdapter<any> | undefined {
    return this.adapters.get(type);
  }

  public require(type: SourceType): SourceAdapter<any> {
    const adapter = this.adapters.get(type);
    if (!adapter) {
      throw new Error(`No source adapter registered for source type "${type}".`);
    }
    return adapter;
  }

  public listTypes(): SourceType[] {
    return Array.from(this.adapters.keys());
  }
}

export const defaultSourceRegistry = new SourceRegistry([
  WebUrlSource,
  RssSource,
  GitHubRepoSource,
  LocalFileSource,
]);
