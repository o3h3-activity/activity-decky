import type {
	AppAchievement,
	AppAchievements,
} from "@decky/ui/dist/globals/steam-client/App";
import { LifetimeScope } from "@steam/lifetimeScope";
import type { PlatformAchievement } from "@typings/achievements";
import logger from "@utils/logger";
import { isNil } from "es-toolkit";
import { toSteamAchievement } from "./toSteamAchievement";

export type MappedAchievements = {
	details: AppAchievements;
	platformAchievements: PlatformAchievement[];
	readonly platformAchievementsById: ReadonlyMap<string, PlatformAchievement>;
	rgAchievements: AppAchievement[];
};

type CachedAchievements = { data: MappedAchievements; fetchedAt: number };

const PROGRESS_FRESHNESS_MS = 60_000;

/** Steam shows at most three highlighted achievements per app. */
const HIGHLIGHT_COUNT = 3;

export abstract class AchievementsProvider {
	abstract readonly name: string;

	protected readonly failureRetryMs: number = 60_000;

	protected readonly scope = new LifetimeScope("Achievements/Provider");
	private generation = 0;
	private readonly invalidationListeners = new Set<() => void>();

	private readonly cacheByAppId = new Map<number, CachedAchievements>();
	private readonly failedAtByAppId = new Map<number, number>();
	private readonly fetchByAppId = new Map<
		number,
		Promise<MappedAchievements | undefined>
	>();

	constructor() {
		this.scope.addDisposer(() => {
			this.invalidate();
			this.invalidationListeners.clear();
		});
	}

	protected get disposed(): boolean {
		return this.scope.signal.aborted;
	}

	/** Shared epoch for provider data and consumers' pending work. */
	get invalidationVersion(): number {
		return this.generation;
	}

	/** Called synchronously after old data and requests have been invalidated. */
	onInvalidated(listener: () => void): () => void {
		this.invalidationListeners.add(listener);

		return () => {
			this.invalidationListeners.delete(listener);
		};
	}

	/** Do not reuse progress, failed lookups, or requests from the previous epoch. */
	protected invalidate(): void {
		this.generation += 1;
		this.cacheByAppId.clear();
		this.failedAtByAppId.clear();
		this.fetchByAppId.clear();

		for (const listener of this.invalidationListeners) {
			listener();
		}
	}

	getCached(appId: number): MappedAchievements | undefined {
		return this.cacheByAppId.get(appId)?.data;
	}

	/** Whether a view can start a refresh rather than use cached or pending progress. */
	shouldFetch(appId: number): boolean {
		if (this.disposed || this.fetchByAppId.has(appId)) {
			return false;
		}

		const cached = this.cacheByAppId.get(appId);

		return !(cached && this.isFresh(cached)) && !this.isInFailureBackoff(appId);
	}

	async getAchievements(
		appId: number,
		{ revalidateIfStale = false }: { revalidateIfStale?: boolean } = {},
	): Promise<MappedAchievements | undefined> {
		if (this.disposed) {
			return undefined;
		}

		const generation = this.generation;
		const cached = this.cacheByAppId.get(appId);

		if (cached && (!revalidateIfStale || this.isFresh(cached))) {
			return cached.data;
		}

		let fetchPromise = this.fetchByAppId.get(appId);

		if (isNil(fetchPromise)) {
			if (this.isInFailureBackoff(appId)) {
				return cached?.data;
			}

			fetchPromise = this.load(appId, generation).finally(() => {
				if (this.fetchByAppId.get(appId) === fetchPromise) {
					this.fetchByAppId.delete(appId);
				}
			});

			this.fetchByAppId.set(appId, fetchPromise);
		}

		const achievements = await fetchPromise;

		return this.disposed || generation !== this.generation
			? undefined
			: (achievements ?? this.getCached(appId));
	}

	/** Ends this provider's lifetime; the next session needs a fresh instance. */
	unMount(): void {
		this.scope.unMount();
	}

	private isFresh(entry: CachedAchievements): boolean {
		return Date.now() - entry.fetchedAt < PROGRESS_FRESHNESS_MS;
	}

	private isInFailureBackoff(appId: number): boolean {
		const failedAt = this.failedAtByAppId.get(appId);

		if (isNil(failedAt)) {
			return false;
		}

		if (Date.now() - failedAt < this.failureRetryMs) {
			return true;
		}

		this.failedAtByAppId.delete(appId);

		return false;
	}

	protected abstract fetchPlatformAchievements(
		appId: number,
	): Promise<PlatformAchievement[] | undefined>;

	private async load(
		appId: number,
		generation: number,
	): Promise<MappedAchievements | undefined> {
		try {
			const list = await this.fetchPlatformAchievements(appId);

			if (this.disposed || generation !== this.generation) {
				return undefined;
			}

			if (isNil(list)) {
				this.failedAtByAppId.set(appId, Date.now());

				return undefined;
			}

			const mapped = this.mapToSteam(list);

			this.cacheByAppId.set(appId, { data: mapped, fetchedAt: Date.now() });
			this.failedAtByAppId.delete(appId);

			return mapped;
		} catch (error) {
			if (this.disposed || generation !== this.generation) {
				return undefined;
			}

			this.failedAtByAppId.set(appId, Date.now());

			logger.error(
				`[Achievements][${this.name}] Failed to load appId=${appId}`,
				{ error },
			);

			return undefined;
		}
	}

	private mapToSteam(achievements: PlatformAchievement[]): MappedAchievements {
		const platformAchievementsById = new Map<string, PlatformAchievement>();

		for (const achievement of achievements) {
			platformAchievementsById.set(achievement.id, achievement);
		}

		const all = achievements.map(toSteamAchievement);
		const achievedItems = all.filter((item) => item.bAchieved);
		const unachievedItems = all.filter((item) => !item.bAchieved);
		const vecHighlight = [...achievedItems]
			.sort((a, b) => b.rtUnlocked - a.rtUnlocked)
			.slice(0, HIGHLIGHT_COUNT);
		const vecAchievedHidden = achievedItems.filter((item) => item.bHidden);

		if (logger.isDebugEnabled()) {
			logger.debug(
				`[Achievements][${this.name}] Mapped: nTotal=${all.length}, nAchieved=${achievedItems.length}, vecHighlight=${vecHighlight.map((a) => a.strName).join(", ")}`,
			);
		}

		return {
			details: {
				nAchieved: achievedItems.length,
				nTotal: all.length,
				vecAchievedHidden,
				vecHighlight,
				vecUnachieved: unachievedItems,
			},
			platformAchievements: achievements,
			platformAchievementsById,
			rgAchievements: [...achievedItems, ...unachievedItems],
		};
	}
}
