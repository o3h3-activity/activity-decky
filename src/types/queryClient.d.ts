export type QueryCacheEntry = {
	queryKey?: unknown[];
};

export type QueryCacheEvent = {
	action?: { type: string };
	query: QueryCacheEntry;
	type: string;
};

export type SteamQueryCache = {
	subscribe: (listener: (event: QueryCacheEvent) => void) => () => void;
};

export type ExactQueryFilter = {
	exact: true;
	queryKey: readonly unknown[];
};

/**
 * Steam's TanStack Query client. Cancel, invalidate, and reset return promises that never reject
 * (fetch errors are swallowed without `throwOnError`), so callers fire and forget them.
 */
export type SteamQueryClient = {
	cancelQueries: (
		filter: ExactQueryFilter,
		options?: { revert: boolean },
	) => unknown;
	getQueryCache: () => SteamQueryCache;
	getQueryData: (key: readonly unknown[]) => unknown;
	invalidateQueries: (
		filter: { predicate: (query: QueryCacheEntry) => boolean },
		options?: { cancelRefetch?: boolean },
	) => unknown;
	removeQueries: (filter: ExactQueryFilter) => void;
	resetQueries: (options: {
		predicate: (query: QueryCacheEntry) => boolean;
	}) => unknown;
	setQueryData: (key: readonly unknown[], data: unknown) => unknown;
};
