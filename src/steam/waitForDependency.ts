import { waitFor } from "@utils/waitFor";
import { isNil } from "es-toolkit";
import type { LifetimeScope } from "./lifetimeScope";

export const DEPENDENCY_POLL_INTERVAL_MS = 500;
export const DEPENDENCY_READY_TIMEOUT_MS = 15_000;

/**
 * Polls for a non-nullish dependency, preserving the successful lookup value.
 * Timeout returns undefined; cancellation throws for the owner's install catch.
 * The caller owns dependency grouping, timing, diagnostics, and installation.
 */
export async function waitForDependency<T>(
	scope: LifetimeScope,
	lookup: () => T,
	interval: number,
	timeout: number,
): Promise<NonNullable<T> | undefined> {
	scope.signal.throwIfAborted();

	let dependency: T | undefined;
	const found = await waitFor(
		() => {
			dependency = lookup();

			return !isNil(dependency);
		},
		interval,
		timeout,
		scope.signal,
	);

	scope.signal.throwIfAborted();

	return found ? (dependency ?? undefined) : undefined;
}

/** A dependency that was found, or the labels of the parts Steam lacks. */
export type DependencyLookup<T> =
	| Readonly<{ found: T }>
	| Readonly<{ missing: readonly string[] }>;

type LabeledLookups = Readonly<
	Record<string, readonly [label: string, lookup: () => unknown]>
>;

type FoundDependencies<T extends LabeledLookups> = {
	[K in keyof T]: NonNullable<ReturnType<T[K][1]>>;
};

/**
 * Polls several labeled dependencies until every one is found. Timeout names
 * those the last poll missed; cancellation throws like `waitForDependency`.
 */
export async function waitForDependencies<const T extends LabeledLookups>(
	scope: LifetimeScope,
	lookups: T,
	interval: number,
	timeout: number,
): Promise<DependencyLookup<FoundDependencies<T>>> {
	let missing: string[] = [];
	const found = await waitForDependency(
		scope,
		() => {
			const values: Record<string, unknown> = {};

			missing = [];

			for (const [key, [label, lookup]] of Object.entries(lookups)) {
				const value = lookup();

				if (isNil(value)) {
					missing.push(label);
				} else {
					values[key] = value;
				}
			}

			return missing.length === 0 ? values : undefined;
		},
		interval,
		timeout,
	);

	return found ? { found: found as FoundDependencies<T> } : { missing };
}
