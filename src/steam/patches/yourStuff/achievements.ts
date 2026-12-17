import { callOriginal, replacePatch } from "@decky/ui";
import type {
	AppAchievementResponse,
	AppAchievements,
} from "@decky/ui/dist/globals/steam-client/App";
import { EResult } from "@decky/ui/dist/globals/steam-client/shared";
import type { AchievementsProvider } from "@steam/achievements/achievementsProvider";
import type { Games } from "@steam/games";
import { LifetimeScope } from "@steam/lifetimeScope";
import { createSteamRpcResponse } from "@steam/patches/rpcResponse";
import { isSupportedShortcut } from "@steam/patches/shortcutEligibility";
import { AchievementService } from "@steam/proxy/achievementService";
import { App } from "@steam/proxy/app";
import { QueryClient } from "@steam/proxy/queryClient";
import {
	DEPENDENCY_POLL_INTERVAL_MS,
	DEPENDENCY_READY_TIMEOUT_MS,
	waitForDependency,
} from "@steam/waitForDependency";
import type { PlatformAchievement } from "@typings/achievements";
import type { QueryCacheEntry, SteamQueryClient } from "@typings/queryClient";
import { isObjectLike } from "@utils/isObjectLike";
import logger from "@utils/logger";
import { isPositiveSafeInteger } from "@utils/safeInteger";
import { isNil } from "es-toolkit";
import { AchievementArtworkProbe } from "./achievementArtworkProbe";

const createEmptyAchievements = (): AppAchievements => ({
	nAchieved: 0,
	nTotal: 0,
	vecAchievedHidden: [],
	vecHighlight: [],
	vecUnachieved: [],
});

type AppDetailsStoreLike = {
	GetAchievements(appId: number): AppAchievements | undefined;
	GetAppData(appId: number): null | {
		details: Nullable<{ achievements?: AppAchievements; unAppID?: number }>;
	};
};

type NativeAchievementRequest = {
	appid?: unknown;
	steamid?: unknown;
};
type NativeSchemaAchievement = {
	api_name: string;
	archived: boolean;
	description: string;
	groupid: number;
	hidden: boolean;
	icon_achieved: string;
	icon_unachieved: string;
	internal_key: number;
	name: string;
};
type NativeAchievementSchema = {
	groups: { achievements: NativeSchemaAchievement[] }[];
};
type NativeSchemaQueryKey = [
	typeof NATIVE_ACHIEVEMENTS_QUERY_KEY,
	number,
	"schema" | "schema_v2",
];

const BASE_ACHIEVEMENT_GROUP_ID = 0;
const NATIVE_ACHIEVEMENTS_QUERY_KEY = "achievements";
const NATIVE_SCHEMA_QUERY_KEY_LENGTH = 3;
const NATIVE_USER_QUERY_KEY_LENGTH = 4;
const REVALIDATE_STALE_PROGRESS = { revalidateIfStale: true };

/**
 * Supplies provider achievements to each of Steam's achievement views.
 *
 * Patching one API is not enough; Steam reads achievements in three ways:
 * - `appDetailsStore.GetAchievements` returns a summary synchronously. A
 *   missing `vecHighlight` makes Steam load native cached data, so we return
 *   an empty summary while loading and later write the provider's summary.
 * - The SteamClient APIs return promises containing `result` and `data`.
 *   We supply the current user's list and an empty friend list.
 * - The newer UI calls `GetGameAchievements`,
 *   `GetGlobalAchievementPercentages`, and `GetUserAchievements`. It expects
 *   `GetEResult()` and `Body()` methods, not plain JSON.
 *
 * Schema, percentages, and unlocks must use the same `internal_key`: that is
 * how Steam joins the three responses. We use one-based provider-array
 * indexes and put every achievement in group 0. Steam creates this base group
 * even when the schema response has no groups.
 *
 * Only supported shortcuts are intercepted. The user-achievement RPC also
 * checks the requested SteamID, so it cannot return our user's unlocks for
 * someone else. Provider invalidation clears injected summaries and resets
 * the affected queries to avoid keeping unlocks from a previous account.
 */
export class SteamYourStuffAchievementsPatcher {
	private readonly scope = new LifetimeScope("Achievements", "achievements");
	/** Present once Steam's native achievement service is patched. */
	private artwork: AchievementArtworkProbe | undefined;

	private readonly injectScheduled = new Map<number, number>();
	private readonly injectedAchievementsByAppId = new Map<
		number,
		AppAchievements
	>();

	private appDetailsStore: AppDetailsStoreLike | undefined;

	private readonly nativeQueryAppIds = new Set<number>();
	private nativeQueryClient: SteamQueryClient | undefined;

	constructor(
		private readonly provider: AchievementsProvider,
		private readonly games: Games,
	) {
		this.scope.addDisposer(
			this.provider.onInvalidated(() => {
				this.clearInjectedAchievements();
				this.resetNativeAchievementQueries();
			}),
		);

		this.scope.addDisposer(() => {
			this.clearInjectedAchievements();
			this.clearNativeAchievementQueries();
		});

		this.scope.installGuarded(() => this.installPatches());
	}

	private async installPatches(): Promise<void> {
		const store = await waitForDependency(
			this.scope,
			() =>
				window.appDetailsStore as unknown as AppDetailsStoreLike | undefined,
			DEPENDENCY_POLL_INTERVAL_MS,
			DEPENDENCY_READY_TIMEOUT_MS,
		);

		if (!store) {
			this.scope.reportInstallation({
				detail: "Steam’s app details store wasn’t found.",
				state: "unavailable",
			});

			this.unMount();

			return;
		}

		this.appDetailsStore = store;

		logger.debug("[Achievements] `appDetailsStore` found. Installing patches.");
		this.patchGetAchievements(store);
		this.patchSteamClientAchievements(store);

		const nativeSchemaPatched = this.patchNativeAchievementQueries();

		if (nativeSchemaPatched) {
			this.artwork = new AchievementArtworkProbe(
				this.scope.reporter("achievementArtwork"),
			);
		}

		this.patchAchievementIconUrls();

		const queryClient = this.getNativeQueryClient();

		if (queryClient) {
			queryClient.invalidateQueries({
				predicate: (query: QueryCacheEntry) => {
					const [area, appId] = query.queryKey ?? [];

					if (
						area !== NATIVE_ACHIEVEMENTS_QUERY_KEY ||
						typeof appId !== "number" ||
						!isSupportedShortcut(this.games, appId)
					) {
						return false;
					}

					this.nativeQueryAppIds.add(appId);

					return true;
				},
			});
		}

		this.scope.reportInstallation(
			nativeSchemaPatched
				? { state: "installed" }
				: {
						detail:
							"Steam’s native achievement service wasn’t found, so only the achievement summary is patched.",
						state: "degraded",
					},
		);
	}

	/**
	 * Steam resolves schema icons after reading the query cache. Its gamepad
	 * URL builder treats every icon as a filename, even absolute badge URLs.
	 */
	private patchAchievementIconUrls(): void {
		const store = window.urlStore;

		if (
			!store ||
			!("BuildCachedAchievementIconURL" in store) ||
			typeof store.BuildCachedAchievementIconURL !== "function"
		) {
			logger.error(
				"[Achievements] Steam achievement icon URL builder not found.",
			);

			return;
		}

		this.scope.add(
			replacePatch(
				store,
				"BuildCachedAchievementIconURL",
				([appId, icon]: unknown[]) =>
					typeof icon === "string" &&
					icon.startsWith("https://") &&
					typeof appId === "number" &&
					isSupportedShortcut(this.games, appId)
						? icon
						: callOriginal,
			),
		);
	}

	private patchGetAchievements(store: AppDetailsStoreLike): void {
		this.scope.add(
			replacePatch(store, "GetAchievements", (args) => {
				const appId = Number(args[0]);

				if (!isSupportedShortcut(this.games, appId)) {
					return callOriginal;
				}

				logger.once.debug(
					`[Achievements][GetAchievements] appId=${appId} is a shortcut -> ${this.provider.name}`,
				);

				const cached = this.provider.getCached(appId);
				const fromStore = store.GetAppData(appId)?.details?.achievements;

				if (this.provider.shouldFetch(appId)) {
					this.ensureAchievements(store, appId).catch((error: unknown) => {
						if (!this.scope.signal.aborted) {
							logger.error(`[Achievements] Failed to load app ${appId}`, error);
						}
					});
				}

				if (!cached) {
					return fromStore &&
						this.injectedAchievementsByAppId.get(appId) === fromStore
						? fromStore
						: createEmptyAchievements();
				}

				if (fromStore === cached.details) {
					this.injectedAchievementsByAppId.set(appId, fromStore);

					return fromStore;
				}

				this.scheduleInject(store, appId);

				return cached.details;
			}),
		);
	}

	private patchNativeAchievementQueries(): boolean {
		const service = AchievementService.getAchievementService();

		if (!service) {
			return false;
		}

		this.scope.add(
			replacePatch(service, "GetGameAchievements", (args) => {
				const request = this.readNativeAchievementRequest(args);

				if (!request || !isSupportedShortcut(this.games, request.appId)) {
					return callOriginal;
				}

				this.nativeQueryAppIds.add(request.appId);

				return this.respondNativeSchema(request.appId);
			}),
		);

		this.scope.add(
			replacePatch(service, "GetGlobalAchievementPercentages", (args) => {
				const request = this.readNativeAchievementRequest(args);

				if (!request || !isSupportedShortcut(this.games, request.appId)) {
					return callOriginal;
				}

				this.nativeQueryAppIds.add(request.appId);

				return this.respondNativeGlobalPercentages(request.appId);
			}),
		);

		this.scope.add(
			replacePatch(service, "GetUserAchievements", (args) => {
				const request = this.readNativeAchievementRequest(args);
				const currentSteamId = App.getCurrentUserIdAsU64();

				if (
					!request?.steamId ||
					currentSteamId !== request.steamId ||
					!isSupportedShortcut(this.games, request.appId)
				) {
					return callOriginal;
				}

				this.nativeQueryAppIds.add(request.appId);

				return this.respondNativeUserAchievements(request.appId);
			}),
		);

		return true;
	}

	private readNativeAchievementRequest(
		args: unknown[],
	): undefined | { appId: number; steamId?: string } {
		const request = args[1];

		if (!isObjectLike(request)) {
			return undefined;
		}

		const candidate = request as NativeAchievementRequest;

		if (!isPositiveSafeInteger(candidate.appid)) {
			return undefined;
		}

		return {
			appId: candidate.appid,
			...(typeof candidate.steamid === "string" && candidate.steamid.length > 0
				? { steamId: candidate.steamid }
				: {}),
		};
	}

	private async respondNativeSchema(appId: number): Promise<object> {
		const achievements = await this.loadNativeAchievements(appId);
		const entries = this.createNativeSchemaAchievements(achievements);

		this.getNativeQueryClient();

		return this.createNativeResponse({
			groups: () => [],
			schema_hash: () => 0,
			schema_version: () => 0,
			toObject: () => ({
				achievements: entries.map((entry) => ({
					archived: entry.archived,
					groupid: entry.groupid,
					hidden: entry.hidden,
					icon: entry.icon_achieved,
					icon_gray: entry.icon_unachieved,
					internal_key: entry.internal_key,
					internal_name: entry.api_name,
					localized_desc: entry.description,
					localized_name: entry.name,
				})),
			}),
		});
	}

	private async respondNativeGlobalPercentages(appId: number): Promise<object> {
		const achievements = await this.loadNativeAchievements(appId);

		return this.createNativeResponse({
			achievements: () =>
				achievements.map((achievement, index) => ({
					internal_key: () => index + 1,
					player_percent_unlocked: () => achievement.global_percent,
				})),
		});
	}

	private async respondNativeUserAchievements(appId: number): Promise<object> {
		const achievements = await this.loadNativeAchievements(appId);
		let achievedCount = 0;
		let lastUnlockTime = 0;

		for (const achievement of achievements) {
			if (achievement.achieved) {
				achievedCount += 1;
				lastUnlockTime = Math.max(lastUnlockTime, achievement.unlock_time);
			}
		}

		return this.createNativeResponse({
			achievements: () =>
				achievements.map((achievement, index) => ({
					internal_key: () => index + 1,
					progress_float: () => undefined,
					progress_int: () => undefined,
					unlock_time: () => achievement.unlock_time,
					unlocked: () => achievement.achieved,
				})),
			groups: () =>
				achievements.length === 0
					? []
					: [
							{
								completed_achievements: () => achievedCount,
								groupid: () => BASE_ACHIEVEMENT_GROUP_ID,
								is_achievable: () => true,
								is_completed: () => achievedCount === achievements.length,
								time_completed: () =>
									achievedCount === achievements.length ? lastUnlockTime : 0,
							},
						],
			schema_hash: () => 0,
		});
	}

	private async loadNativeAchievements(
		appId: number,
	): Promise<PlatformAchievement[]> {
		const generation = this.provider.invalidationVersion;
		const mapped = await this.provider.getAchievements(
			appId,
			REVALIDATE_STALE_PROGRESS,
		);

		this.scope.signal.throwIfAborted();

		if (generation !== this.provider.invalidationVersion) {
			throw new DOMException("Activity account changed", "AbortError");
		}

		if (isNil(mapped)) {
			throw new Error(
				`[Achievements] ${this.provider.name} metadata unavailable for appId=${appId}`,
			);
		}

		return mapped.platformAchievements;
	}

	private createNativeSchemaAchievements(
		achievements: PlatformAchievement[],
	): NativeSchemaAchievement[] {
		return achievements.map((achievement, index) => ({
			api_name: achievement.id,
			archived: false,
			description: achievement.description,
			groupid: BASE_ACHIEVEMENT_GROUP_ID,
			hidden: achievement.hidden,
			icon_achieved: achievement.unlocked_icon ?? achievement.icon,
			icon_unachieved: achievement.icon,
			internal_key: index + 1,
			name: achievement.name,
		}));
	}

	private createNativeResponse(body: object): object {
		return {
			...createSteamRpcResponse(() => body),
			Hdr: () => ({ transport_error: () => 0 }),
		};
	}

	/**
	 * Restores badge URLs after Steam converts the schema response.
	 *
	 * Steam prefixes `icon` and `icon_gray` with its app-image CDN path even
	 * when they already contain absolute URLs. Sending the right URLs in the
	 * RPC is not enough: we must fix `icon_achieved` and `icon_unachieved` in
	 * the cached schema, using `api_name` to find the provider achievement.
	 *
	 * Only legacy `schema` entries for intercepted apps are changed. Comparing
	 * URLs before `setQueryData` stops its cache notification from repeating
	 * the write. Newer `schema_v2` entries are only shown to the artwork probe.
	 *
	 * A cached current-player query can also mount without running its RPC.
	 */
	private subscribeNativeAchievementQueries(client: SteamQueryClient): void {
		this.scope.addDisposer(
			client.getQueryCache().subscribe((event) => {
				if (this.scope.signal.aborted) {
					return;
				}

				if (event.type === "observerAdded" && this.artwork) {
					this.refreshObservedNativeProgress(client, event.query);

					return;
				}

				const key = event.query.queryKey;

				if (
					event.type !== "updated" ||
					event.action?.type !== "success" ||
					!this.isManagedSchemaKey(key)
				) {
					return;
				}

				// Our own `setQueryData` write carries no new schema from Steam.
				const artwork =
					"manual" in event.action && event.action.manual === true
						? undefined
						: this.artwork;

				if (key[2] === "schema_v2" && !artwork) {
					return;
				}

				const cached = this.provider.getCached(key[1]);
				const schema = client.getQueryData(key) as
					| NativeAchievementSchema
					| undefined;

				if (!cached || !Array.isArray(schema?.groups)) {
					return;
				}

				if (key[2] === "schema_v2") {
					artwork?.observeV2Schema(
						key[1],
						schema,
						cached.platformAchievementsById,
					);

					return;
				}

				// Steam prefixes schema icons with its CDN, even for absolute badge URLs.
				let changed = false;
				const groups = schema.groups.map((group) => {
					let groupChanged = false;
					const achievements = group.achievements.map((achievement) => {
						const source = cached.platformAchievementsById.get(
							achievement.api_name,
						);
						const icon = source?.unlocked_icon ?? source?.icon;

						if (
							!source ||
							(achievement.icon_achieved === icon &&
								achievement.icon_unachieved === source.icon)
						) {
							return achievement;
						}

						groupChanged = true;

						return {
							...achievement,
							icon_achieved: icon,
							icon_unachieved: source.icon,
						};
					});

					if (!groupChanged) {
						return group;
					}

					changed = true;

					return { ...group, achievements };
				});

				if (changed) {
					client.setQueryData(key, { ...schema, groups });
				}

				artwork?.observeLegacySchema(schema, cached.platformAchievementsById);
			}),
		);
	}

	private refreshObservedNativeProgress(
		client: SteamQueryClient,
		query: QueryCacheEntry,
	): void {
		const key = query.queryKey;

		if (
			key?.length !== NATIVE_USER_QUERY_KEY_LENGTH ||
			key[0] !== NATIVE_ACHIEVEMENTS_QUERY_KEY ||
			key[2] !== "user_achievements"
		) {
			return;
		}

		const [, appId, , steamId] = key;

		if (
			!isPositiveSafeInteger(appId) ||
			typeof steamId !== "string" ||
			steamId.length === 0 ||
			!isSupportedShortcut(this.games, appId) ||
			steamId !== App.getCurrentUserIdAsU64()
		) {
			return;
		}

		this.nativeQueryAppIds.add(appId);

		if (client.getQueryData(key) === undefined) {
			return;
		}

		const generation = this.provider.invalidationVersion;

		// Let Steam make its mount fetch decision first; don't cancel that fetch.
		queueMicrotask(() => {
			if (
				this.scope.signal.aborted ||
				generation !== this.provider.invalidationVersion ||
				!isSupportedShortcut(this.games, appId) ||
				steamId !== App.getCurrentUserIdAsU64()
			) {
				return;
			}

			client.invalidateQueries(
				{ predicate: (candidate) => candidate === query },
				{ cancelRefetch: false },
			);
		});
	}

	private isManagedSchemaKey(key?: unknown[]): key is NativeSchemaQueryKey {
		return (
			key?.length === NATIVE_SCHEMA_QUERY_KEY_LENGTH &&
			key[0] === NATIVE_ACHIEVEMENTS_QUERY_KEY &&
			typeof key[1] === "number" &&
			(key[2] === "schema" || key[2] === "schema_v2") &&
			isSupportedShortcut(this.games, key[1]) &&
			this.nativeQueryAppIds.has(key[1])
		);
	}

	private getNativeQueryClient(): SteamQueryClient | undefined {
		if (!this.nativeQueryClient) {
			const client = QueryClient.getQueryClient();

			if (client) {
				this.nativeQueryClient = client;
				this.subscribeNativeAchievementQueries(client);
			}

			this.artwork?.queryCacheChecked(client !== undefined);
		}

		return this.nativeQueryClient;
	}

	private resetNativeAchievementQueries(): void {
		const client = this.nativeQueryClient ?? QueryClient.getQueryClient();

		if (!client) {
			return;
		}

		client.resetQueries({
			predicate: (query: QueryCacheEntry) => {
				const [area, appId] = query.queryKey ?? [];

				return (
					area === NATIVE_ACHIEVEMENTS_QUERY_KEY &&
					typeof appId === "number" &&
					this.nativeQueryAppIds.has(appId)
				);
			},
		});
	}

	private clearNativeAchievementQueries(): void {
		this.resetNativeAchievementQueries();
		this.nativeQueryAppIds.clear();
	}

	private patchSteamClientAchievements(store: AppDetailsStoreLike): void {
		const apps = SteamClient.Apps;

		this.scope.add(
			replacePatch(apps, "GetMyAchievementsForApp", (args) => {
				const appId = Number(args[0]);

				if (!isSupportedShortcut(this.games, appId)) {
					return callOriginal;
				}

				logger.once.debug(
					`[Achievements][GetMyAchievementsForApp] appId=${appId} is a shortcut -> ${this.provider.name}`,
				);

				return this.respondMyAchievements(store, appId);
			}),
		);

		this.scope.add(
			replacePatch(apps, "GetFriendAchievementsForApp", (args) => {
				const appId = Number(args[0]);

				if (!isSupportedShortcut(this.games, appId)) {
					return callOriginal;
				}

				logger.once.debug(
					`[Achievements][GetFriendAchievementsForApp] appId=${appId} -> empty (no friend ${this.provider.name} data)`,
				);

				return Promise.resolve({
					data: { rgAchievements: [] },
					result: EResult.OK,
				} satisfies AppAchievementResponse);
			}),
		);
	}

	private async respondMyAchievements(
		store: AppDetailsStoreLike,
		appId: number,
	): Promise<AppAchievementResponse> {
		await this.ensureAchievements(store, appId);

		const mapped = this.provider.getCached(appId);
		const rgAchievements = mapped?.rgAchievements ?? [];

		logger.debug(
			`[Achievements] GetMyAchievementsForApp(${appId}) -> ${String(rgAchievements.length)} item(s)`,
		);

		return {
			data: { rgAchievements },
			result: EResult.OK,
		};
	}

	private async ensureAchievements(
		store: AppDetailsStoreLike,
		appId: number,
	): Promise<void> {
		const generation = this.provider.invalidationVersion;
		const data = await this.provider.getAchievements(
			appId,
			REVALIDATE_STALE_PROGRESS,
		);

		if (!data || generation !== this.provider.invalidationVersion) {
			return;
		}

		this.scheduleInject(store, appId);
	}

	/**
	 * Writes the summary on the next tick, outside `GetAchievements`.
	 *
	 * Reads for the same app share one pending timer. Use the latest provider
	 * snapshot and Steam app data when the timer runs. Logout or a provider
	 * account change cancels the write.
	 */
	private scheduleInject(store: AppDetailsStoreLike, appId: number): void {
		if (this.scope.signal.aborted || this.injectScheduled.has(appId)) {
			return;
		}

		const generation = this.provider.invalidationVersion;

		this.injectScheduled.set(appId, generation);

		setTimeout(() => {
			if (this.injectScheduled.get(appId) === generation) {
				this.injectScheduled.delete(appId);
			}

			if (
				this.scope.signal.aborted ||
				generation !== this.provider.invalidationVersion
			) {
				return;
			}

			const data = this.provider.getCached(appId)?.details;

			if (data) {
				this.inject(store, appId, data);
			}
		}, 0);
	}

	/**
	 * Removes a summary only if it is still the object we injected.
	 * Steam can replace `details` through `AppDetailsChanged`; cleanup must
	 * not delete achievement data written since then.
	 */
	private clearInjectedAchievements(): void {
		this.injectScheduled.clear();
		const store = this.appDetailsStore;

		if (store) {
			for (const [appId, achievements] of this.injectedAchievementsByAppId) {
				const details = store.GetAppData(appId)?.details;

				if (details?.achievements === achievements) {
					delete details.achievements;
				}
			}
		}

		this.injectedAchievementsByAppId.clear();
	}

	private inject(
		store: AppDetailsStoreLike,
		appId: number,
		data: AppAchievements,
	): void {
		const appData = store.GetAppData(appId);

		if (isNil(appData)) {
			logger.error(
				`[Achievements] GetAppData(${appId}) returned nothing. Cannot inject.`,
			);

			return;
		}

		const current = appData.details?.achievements;

		if (current === data) {
			this.injectedAchievementsByAppId.set(appId, data);

			return;
		}

		if (isNil(appData.details)) {
			appData.details = { achievements: data, unAppID: appId };
		} else {
			appData.details.achievements = data;
		}

		this.injectedAchievementsByAppId.set(appId, data);

		logger.debug(
			`[Achievements] Injected into appDetailsStore: appId=${appId}`,
		);
	}

	unMount(): void {
		this.scope.unMount();
	}
}
