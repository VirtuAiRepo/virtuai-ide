import type { HistorySearchResult } from "@thinkrail/contracts";

export const SCOPE_ORDER = ["chat", "workspace", "project", "all"] as const;
export type ScopeKind = (typeof SCOPE_ORDER)[number];

/** Default scopes for IDE-local history; VirtuAI results may narrow this. */
export const DEFAULT_SCOPE_ORDER: ScopeKind[] = [...SCOPE_ORDER];

/** Scopes the overlay should offer for a history.search result. */
export function scopesForResult(result: HistorySearchResult | null): ScopeKind[] {
	const offered = result?.availableScopes;
	if (!offered || offered.length === 0) return DEFAULT_SCOPE_ORDER;
	const allowed = new Set(offered);
	return SCOPE_ORDER.filter((kind) => allowed.has(kind));
}
