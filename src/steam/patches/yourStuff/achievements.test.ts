import type { DeviceAuthorizationState } from "@api/account";
import type { callOriginal, replacePatch } from "@decky/ui";
import {
	callOriginal as deckyCallOriginal,
	replacePatch as deckyReplacePatch,
} from "@decky/ui/dist/utils/patcher.js";
import type { AchievementsProvider } from "@steam/achievements/achievementsProvider";
import { RetroAchievements } from "@steam/achievements/retroAchievements";
import type { Games } from "@steam/games";
import { Game } from "@steam/games/game";
import type { AppStore } from "@steam/proxy/appStore";
import { steamIntegrationStore } from "@stores/steamIntegration";
import { startTestIntegrationSession } from "@stores/steamIntegration.testing";
import type {
	QueryCacheEntry,
	QueryCacheEvent,
	SteamQueryClient,
} from "@typings/queryClient";
import type logger from "@utils/logger";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type Mock,
	vi,
} from "vitest";
import { SteamYourStuffAchievementsPatcher } from "./achievements";

type PatchCallback = (this: unknown, args: unknown[]) => unknown;

type NativeSchemaResponse = {
	Body: () => { toObject: () => unknown };
	GetEResult: () => number;
	Hdr: () => { transport_error: () => number };
};
type NativeUserAchievement = {
	internal_key: () => number;
	unlock_time: () => number;
	unlocked: () => boolean;
};
type NativeUserGroup = {
	completed_achievements: () => number;
	groupid: () => number;
	is_achievable: () => boolean;
};
type NativeUserResponse = {
	Body: () => {
		achievements: () => NativeUserAchievement[];
		groups: () => NativeUserGroup[];
		schema_hash: () => number;
	};
	Hdr: () => { transport_error: () => number };
};

type DeckyUiModule = {
	callOriginal: typeof callOriginal;
	findModuleExport: (predicate: (exported: unknown) => boolean) => unknown;
	replacePatch: typeof replacePatch;
};
type AppStoreModule = { AppStore: typeof AppStore };
type LoggerModule = { default: typeof logger };

const ACTIVITY_STEAM_ID = "76561198000000000";
const UNSUPPORTED_SHORTCUT_ID = 42;
const SUPPORTED_SHORTCUT_ID = 84;
const PROGRESS_FRESHNESS_MS = 60_000;
const CURRENT_USER_ACHIEVEMENTS_KEY = [
	"achievements",
	SUPPORTED_SHORTCUT_ID,
	"user_achievements",
	ACTIVITY_STEAM_ID,
] as const;
const SIGNED_OUT_STATE: DeviceAuthorizationState = {
	accessTokensUrl: "",
	codeExpiresAt: 0,
	message: "",
	retroAchievementsLinked: false,
	retroAchievementsCredentialSync: false,
	status: "signedOut",
	tokenExpiresAt: "",
	userCode: "",
	verificationUri: "",
	verificationUriComplete: "",
};
const MAPPED_ACHIEVEMENTS = {
	details: {
		nAchieved: 1,
		nTotal: 1,
		vecAchievedHidden: [],
		vecHighlight: [{ strID: "earned" }],
		vecUnachieved: [],
	},
	platformAchievements: [],
	platformAchievementsById: new Map(),
	rgAchievements: [{ strID: "earned" }],
};
const BADGE_ACHIEVEMENT = {
	achieved: true,
	description: "Earned description",
	global_percent: 50,
	hidden: false,
	icon: "https://badges.test/locked.png",
	id: "earned",
	name: "Earned",
	unlock_time: 1_700_000_000,
	unlocked_icon: "https://badges.test/earned.png",
};
const MAPPED_BADGE_ACHIEVEMENTS = {
	...MAPPED_ACHIEVEMENTS,
	platformAchievements: [BADGE_ACHIEVEMENT],
	platformAchievementsById: new Map([
		[BADGE_ACHIEVEMENT.id, BADGE_ACHIEVEMENT],
	]),
};

let endIntegrationSession: () => void;

type StoredQuery = {
	data: unknown;
	query: QueryCacheEntry;
	refetch?: () => Promise<unknown>;
};

type TestQueryClient = SteamQueryClient & {
	observeQuery: (
		key: readonly unknown[],
		refetch: () => Promise<unknown>,
	) => void;
	succeedQuery: (key: readonly unknown[], data: unknown) => void;
};

function createClient(): TestQueryClient {
	const listeners = new Set<(event: QueryCacheEvent) => void>();
	const queries = new Map<string, StoredQuery>();

	function writeQuery(
		key: readonly unknown[],
		data: unknown,
		manual?: true,
	): unknown {
		const id = JSON.stringify(key);
		const entry = queries.get(id) ?? { data, query: { queryKey: [...key] } };
		const action = { data, manual, type: "success" };

		entry.data = data;
		queries.set(id, entry);

		for (const listener of listeners) {
			listener({ action, query: entry.query, type: "updated" });
		}

		return data;
	}

	return {
		cancelQueries: async () => undefined,
		getQueryCache: () => ({
			subscribe: (listener) => {
				listeners.add(listener);

				return () => {
					listeners.delete(listener);
				};
			},
		}),
		getQueryData: (key) => queries.get(JSON.stringify(key))?.data,
		invalidateQueries: async ({ predicate }) => {
			for (const { query, refetch } of queries.values()) {
				if (predicate(query) && refetch && query.queryKey) {
					writeQuery(query.queryKey, await refetch());
				}
			}
		},
		observeQuery: (key, refetch) => {
			const entry = queries.get(JSON.stringify(key));

			if (!entry) {
				throw new Error("Seed the query before observing it");
			}

			entry.refetch = refetch;

			for (const listener of listeners) {
				listener({ query: entry.query, type: "observerAdded" });
			}
		},
		removeQueries: ({ queryKey }) => {
			queries.delete(JSON.stringify(queryKey));
		},
		resetQueries: async ({ predicate }) => {
			for (const entry of queries.values()) {
				if (predicate(entry.query)) {
					entry.data = undefined;
				}
			}
		},
		setQueryData: (key, data) => writeQuery(key, data, true),
		succeedQuery: (key, data) => {
			writeQuery(key, data);
		},
	};
}

type AchievementServiceMock = Record<
	| "GetGameAchievements"
	| "GetGlobalAchievementPercentages"
	| "GetUserAchievements",
	Mock<() => unknown>
>;

/** A declaration so hoisted `mocks` can call it; each test gets a fresh service so mock state cannot leak. */
function createAchievementService(): AchievementServiceMock {
	return {
		GetGameAchievements: vi.fn<() => unknown>(),
		GetGlobalAchievementPercentages: vi.fn<() => unknown>(),
		GetUserAchievements: vi.fn<() => unknown>(),
	};
}

const mocks = vi.hoisted(() => ({
	achievementService: createAchievementService(),
	authorizationChanged: undefined as
		| ((state: DeviceAuthorizationState) => void)
		| undefined,
	providerInvalidated: undefined as (() => void) | undefined,
	invalidationVersion: 0,
	progress: vi.fn<(path: string) => Promise<unknown>>(),
	callbacks: new Map<string, PatchCallback>(),
	callOriginal: Symbol("callOriginal"),
	queryClient: undefined as SteamQueryClient | undefined,
	getAchievements: vi.fn<(appId: number) => Promise<unknown>>(),
	getAppData: vi.fn<() => unknown>(),
	getCached: vi.fn<(appId: number) => unknown>(),
	isAppShortcut: vi.fn<(appId: number) => boolean>(),
	isSupported: vi.fn<(appId: number) => boolean>(),
	shouldFetch: vi.fn<(appId: number) => boolean>(),
	unpatch: vi.fn<() => void>(),
}));

vi.mock(
	import("@api/account"),
	() =>
		({
			onDeviceAuthorizationChanged: (
				listener: (state: DeviceAuthorizationState) => void,
			) => {
				mocks.authorizationChanged = listener;

				return () => {
					mocks.authorizationChanged = undefined;
				};
			},
		}) as never,
);

vi.mock(
	import("@api/retroAchievements"),
	() => ({ getRetroAchievements: mocks.progress }) as never,
);

vi.mock(
	import("@decky/ui"),
	() =>
		({
			callOriginal: mocks.callOriginal,
			findModuleExport: vi.fn<
				(predicate: (exported: unknown) => boolean) => unknown
			>((predicate) =>
				[mocks.achievementService, mocks.queryClient].find((candidate) =>
					predicate(candidate),
				),
			),
			replacePatch: vi.fn<
				(
					target: unknown,
					method: string,
					callback: PatchCallback,
				) => { unpatch: () => void }
			>((target, method, callback) => {
				mocks.callbacks.set(method, callback);

				if (method === "BuildCachedAchievementIconURL") {
					return deckyReplacePatch(target, method, (args: unknown[]) => {
						const result = callback(args);

						return result === mocks.callOriginal ? deckyCallOriginal : result;
					});
				}

				return { unpatch: mocks.unpatch };
			}),
		}) as unknown as DeckyUiModule,
);

vi.mock(
	import("@steam/proxy/appStore"),
	() =>
		({
			AppStore: { isAppShortcut: mocks.isAppShortcut },
		}) as unknown as AppStoreModule,
);

vi.mock(
	import("@utils/logger"),
	() =>
		({
			default: {
				debug: vi.fn<(...args: unknown[]) => void>(),
				error: vi.fn<(...args: unknown[]) => void>(),
				info: vi.fn<(...args: unknown[]) => void>(),
				isDebugEnabled: () => false,
				once: { debug: vi.fn<(...args: unknown[]) => void>() },
			},
		}) as unknown as LoggerModule,
);

function createProvider(): AchievementsProvider {
	return {
		get invalidationVersion() {
			return mocks.invalidationVersion;
		},
		onInvalidated: (listener: () => void) => {
			mocks.providerInvalidated = listener;

			return () => {
				mocks.providerInvalidated = undefined;
			};
		},
		getAchievements: mocks.getAchievements,
		getCached: mocks.getCached,
		name: "Test provider",
		shouldFetch: mocks.shouldFetch,
	} as unknown as AchievementsProvider;
}

function expectUncheckedArtwork(detail: string): void {
	const artwork = steamIntegrationStore.session.get()?.achievementArtwork;

	expect(artwork?.state).toBe("notChecked");
	expect(artwork?.detail).toContain(detail);
}

function invalidateProvider(): void {
	mocks.invalidationVersion += 1;
	mocks.providerInvalidated?.();
}

function createGames(): Games {
	return { isSupported: mocks.isSupported } as unknown as Games;
}

type NativePatchResponses = {
	GetGameAchievements: NativeSchemaResponse;
	GetUserAchievements: NativeUserResponse;
};

function invoke<K extends keyof NativePatchResponses>(
	method: K,
	args: unknown[],
): Promise<NativePatchResponses[K]> | symbol;
function invoke(method: string, args: unknown[]): unknown;

function invoke(method: string, args: unknown[]): unknown {
	const callback = mocks.callbacks.get(method);

	if (!callback) {
		throw new Error(`Missing ${method} patch`);
	}

	return callback(args);
}

function requireHandled<T>(response: symbol | T): T {
	if (typeof response === "symbol") {
		throw new TypeError("Expected the achievement patch to handle the request");
	}

	return response;
}

async function installPatcher(
	provider = createProvider(),
): Promise<SteamYourStuffAchievementsPatcher> {
	const patcher = new SteamYourStuffAchievementsPatcher(
		provider,
		createGames(),
	);

	await vi.waitFor(() =>
		expect(mocks.callbacks.get("GetAchievements")).toBeTypeOf("function"),
	);

	return patcher;
}

beforeEach(() => {
	endIntegrationSession = startTestIntegrationSession();
	vi.clearAllMocks();
	mocks.achievementService = createAchievementService();
	mocks.queryClient = undefined;
	mocks.authorizationChanged = undefined;
	mocks.providerInvalidated = undefined;
	mocks.invalidationVersion = 0;
	mocks.progress.mockReset();
	mocks.callbacks.clear();
	mocks.getAppData.mockReset();

	mocks.isAppShortcut.mockReturnValue(true);
	mocks.isSupported.mockReturnValue(false);
	mocks.shouldFetch.mockReturnValue(false);
	mocks.getCached.mockReturnValue(undefined);
	mocks.getAchievements.mockResolvedValue(undefined);
	vi.stubGlobal("window", {
		App: { m_CurrentUser: { strSteamID: ACTIVITY_STEAM_ID } },
		appDetailsStore: {
			GetAchievements: vi.fn<() => unknown>(),
			GetAppData: mocks.getAppData,
		},
		urlStore: {
			BuildCachedAchievementIconURL: (appId: number, icon: string) =>
				`/clientassets/achievements/${appId}/${icon}`,
		},
	});

	vi.stubGlobal("SteamClient", {
		Apps: {
			GetFriendAchievementsForApp: vi.fn<() => unknown>(),
			GetMyAchievementsForApp: vi.fn<() => unknown>(),
		},
	});
});

describe("SteamYourStuffAchievementsPatcher provider invalidation", () => {
	it("removes stored progress from the previous provider epoch", async () => {
		vi.useFakeTimers();
		const appData: { details: { achievements?: unknown; unAppID: number } } = {
			details: { unAppID: SUPPORTED_SHORTCUT_ID },
		};
		const mapped = MAPPED_ACHIEVEMENTS;

		mocks.getAppData.mockReturnValue(appData);
		mocks.isSupported.mockReturnValue(true);
		mocks.getCached.mockReturnValue(mapped);

		const patcher = await installPatcher();

		expect(invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID])).toBe(
			mapped.details,
		);

		await vi.advanceTimersByTimeAsync(1);

		expect(appData.details.achievements).toBe(mapped.details);

		mocks.getCached.mockReturnValue(undefined);
		invalidateProvider();

		expect(appData.details.achievements).toBeUndefined();
		expect(invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID])).toEqual({
			nAchieved: 0,
			nTotal: 0,
			vecAchievedHidden: [],
			vecHighlight: [],
			vecUnachieved: [],
		});

		patcher.unMount();
	});

	it("does not inject queued achievements after invalidation", async () => {
		vi.useFakeTimers();
		const appData: { details: { achievements?: unknown; unAppID: number } } = {
			details: { unAppID: SUPPORTED_SHORTCUT_ID },
		};
		const mapped = MAPPED_ACHIEVEMENTS;

		mocks.getAppData.mockReturnValue(appData);
		mocks.isSupported.mockReturnValue(true);
		mocks.getCached.mockReturnValue(mapped);
		const patcher = await installPatcher();

		expect(invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID])).toBe(
			mapped.details,
		);

		mocks.getCached.mockReturnValue(undefined);
		invalidateProvider();
		await vi.advanceTimersByTimeAsync(1);

		expect(appData.details.achievements).toBeUndefined();
		patcher.unMount();
	});

	it("does not schedule a completed old fetch after invalidation at the await boundary", async () => {
		vi.useFakeTimers();
		const appData: { details: { achievements?: unknown; unAppID: number } } = {
			details: { unAppID: SUPPORTED_SHORTCUT_ID },
		};

		mocks.getAppData.mockReturnValue(appData);
		mocks.isSupported.mockReturnValue(true);
		mocks.getAchievements.mockResolvedValue(MAPPED_ACHIEVEMENTS);
		const patcher = await installPatcher();
		const request = invoke("GetMyAchievementsForApp", [SUPPORTED_SHORTCUT_ID]);

		invalidateProvider();
		await request;
		await vi.advanceTimersByTimeAsync(1);

		expect(appData.details.achievements).toBeUndefined();
		patcher.unMount();
	});

	it("rejects an old provider epoch's schema request", async () => {
		const pending = Promise.withResolvers<unknown>();

		mocks.isSupported.mockReturnValue(true);
		mocks.getAchievements.mockReturnValue(pending.promise);
		const patcher = await installPatcher();
		const request = invoke("GetGameAchievements", [
			undefined,
			{ appid: SUPPORTED_SHORTCUT_ID },
		]);

		invalidateProvider();
		pending.resolve(MAPPED_ACHIEVEMENTS);
		await expect(request).rejects.toMatchObject({ name: "AbortError" });
		patcher.unMount();
	});
});

const RETRO_ACHIEVEMENTS_RESPONSE = {
	Achievements: {
		123: {
			BadgeName: "123",
			DateEarned: "2024-01-01 00:00:00",
			Description: "First trophy",
			DisplayOrder: 1,
			ID: 123,
			NumAwarded: 1,
			Title: "Old account",
		},
	},
	NumDistinctPlayers: 2,
	Title: "A game",
};

const LOCKED_RETRO_ACHIEVEMENTS_RESPONSE = {
	...RETRO_ACHIEVEMENTS_RESPONSE,
	Achievements: {
		123: {
			...RETRO_ACHIEVEMENTS_RESPONSE.Achievements[123],
			DateEarned: undefined,
		},
	},
};

function requestCurrentNativeProgress(): Promise<NativeUserResponse> {
	return requireHandled(
		invoke("GetUserAchievements", [
			undefined,
			{ appid: SUPPORTED_SHORTCUT_ID, steamid: ACTIVITY_STEAM_ID },
		]),
	);
}

async function refetchCurrentNativeProgress(): Promise<{
	achievements: { unlocked: boolean }[];
}> {
	const response = await requestCurrentNativeProgress();

	return {
		achievements: response
			.Body()
			.achievements()
			.map((achievement) => ({ unlocked: achievement.unlocked() })),
	};
}

type ProgressRefreshFixture = {
	appData: { details: { achievements?: unknown; unAppID: number } };
	client: TestQueryClient;
	patcher: SteamYourStuffAchievementsPatcher;
	pending: PromiseWithResolvers<unknown>;
	provider: RetroAchievements;
};

async function createProgressRefreshFixture(): Promise<ProgressRefreshFixture> {
	vi.useFakeTimers();
	const pending = Promise.withResolvers<unknown>();
	const appData: ProgressRefreshFixture["appData"] = {
		details: { unAppID: SUPPORTED_SHORTCUT_ID },
	};
	const client = createClient();

	mocks.queryClient = client;
	mocks.getAppData.mockReturnValue(appData);
	mocks.isSupported.mockImplementation(
		(appId) => appId === SUPPORTED_SHORTCUT_ID,
	);

	mocks.progress
		.mockResolvedValueOnce(LOCKED_RETRO_ACHIEVEMENTS_RESPONSE)
		.mockReturnValueOnce(pending.promise);

	const provider = new RetroAchievements({
		get: async (appId) => Game.launching(appId, `/roms/${appId}.iso`),
	});
	const patcher = await installPatcher(provider);

	await provider.getAchievements(SUPPORTED_SHORTCUT_ID);

	return { appData, client, patcher, pending, provider };
}

describe("RetroAchievements progress through Steam", () => {
	let fixture: ProgressRefreshFixture;

	beforeEach(async () => {
		fixture = await createProgressRefreshFixture();
	});

	afterEach(() => {
		fixture.patcher.unMount();
		fixture.provider.unMount();
	});

	it("returns the stale summary immediately while both RPCs await one refresh", async () => {
		const { appData, pending } = fixture;
		const locked = { nAchieved: 0, nTotal: 1 };

		expect(invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID])).toMatchObject(
			locked,
		);

		expect(appData.details.achievements).toBeUndefined();

		// Age the provider snapshot without running the queued summary write.
		vi.setSystemTime(Date.now() + PROGRESS_FRESHNESS_MS);
		expect(invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID])).toMatchObject(
			locked,
		);

		expect(invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID])).toMatchObject(
			locked,
		);

		await Promise.resolve();
		expect(mocks.progress).toHaveBeenCalledTimes(2);

		const legacy = invoke("GetMyAchievementsForApp", [SUPPORTED_SHORTCUT_ID]);
		const native = refetchCurrentNativeProgress();

		pending.resolve(RETRO_ACHIEVEMENTS_RESPONSE);
		await expect(legacy).resolves.toMatchObject({
			data: { rgAchievements: [{ bAchieved: true, strID: "123" }] },
		});

		await expect(native).resolves.toEqual({
			achievements: [{ unlocked: true }],
		});

		expect(mocks.progress).toHaveBeenCalledTimes(2);

		await vi.advanceTimersByTimeAsync(1);
		expect(appData.details.achievements).toMatchObject({
			nAchieved: 1,
			nTotal: 1,
		});
	});

	it("replaces summary details even when the achievement counts stay the same", async () => {
		const { appData, pending } = fixture;

		invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID]);
		await vi.advanceTimersByTimeAsync(1);
		expect(appData.details.achievements).toMatchObject({
			nAchieved: 0,
			nTotal: 1,
			vecUnachieved: [{ strName: "Old account" }],
		});

		vi.setSystemTime(Date.now() + PROGRESS_FRESHNESS_MS);
		invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID]);
		pending.resolve({
			...LOCKED_RETRO_ACHIEVEMENTS_RESPONSE,
			Achievements: {
				123: {
					...LOCKED_RETRO_ACHIEVEMENTS_RESPONSE.Achievements[123],
					Title: "Updated badge name",
				},
			},
		});

		await vi.advanceTimersByTimeAsync(1);

		expect(appData.details.achievements).toMatchObject({
			nAchieved: 0,
			nTotal: 1,
			vecUnachieved: [{ strName: "Updated badge name" }],
		});
	});

	it("refreshes the observed native progress query without replacing other players' cached data", async () => {
		const { client, pending } = fixture;
		const key = CURRENT_USER_ACHIEVEMENTS_KEY;
		const otherUserKey = [
			"achievements",
			SUPPORTED_SHORTCUT_ID,
			"user_achievements",
			"76561198000000001",
		];
		const unsupportedKey = [
			"achievements",
			UNSUPPORTED_SHORTCUT_ID,
			"user_achievements",
			ACTIVITY_STEAM_ID,
		];
		const locked = { achievements: [{ unlocked: false }] };
		const unlocked = { achievements: [{ unlocked: true }] };

		client.setQueryData(key, locked);
		client.setQueryData(otherUserKey, locked);
		client.setQueryData(unsupportedKey, locked);
		vi.setSystemTime(Date.now() + PROGRESS_FRESHNESS_MS);

		client.observeQuery(otherUserKey, async () => unlocked);
		client.observeQuery(unsupportedKey, async () => unlocked);
		client.observeQuery(key, refetchCurrentNativeProgress);

		await Promise.resolve();
		await Promise.resolve();
		expect(mocks.progress).toHaveBeenCalledTimes(2);
		expect(client.getQueryData(key)).toEqual(locked);

		pending.resolve(RETRO_ACHIEVEMENTS_RESPONSE);
		await vi.waitFor(() => expect(client.getQueryData(key)).toEqual(unlocked));
		expect(client.getQueryData(otherUserKey)).toEqual(locked);
		expect(client.getQueryData(unsupportedKey)).toEqual(locked);

		client.setQueryData(key, locked);
		client.observeQuery(key, refetchCurrentNativeProgress);
		await vi.waitFor(() => expect(client.getQueryData(key)).toEqual(unlocked));
		expect(mocks.progress).toHaveBeenCalledTimes(2);
	});

	it("clears observed cached progress on account change before a queued refetch can run", async () => {
		const { client } = fixture;
		const key = CURRENT_USER_ACHIEVEMENTS_KEY;

		client.setQueryData(key, { achievements: [{ unlocked: false }] });
		client.observeQuery(key, async () => ({
			achievements: [{ unlocked: true }],
		}));

		mocks.authorizationChanged?.(SIGNED_OUT_STATE);

		expect(client.getQueryData(key)).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		expect(client.getQueryData(key)).toBeUndefined();
	});

	it.each(["signedIn", "signedOut"] as const)(
		"%s clears provider and Steam data and aborts the previous account's refresh",
		async (status) => {
			const { appData, client, pending, provider } = fixture;
			const key = CURRENT_USER_ACHIEVEMENTS_KEY;

			client.setQueryData(key, { achievements: [{ unlocked: false }] });
			invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID]);
			await vi.advanceTimersByTimeAsync(1);
			expect(appData.details.achievements).toMatchObject({
				nAchieved: 0,
				nTotal: 1,
			});

			vi.setSystemTime(Date.now() + PROGRESS_FRESHNESS_MS);
			const request = requestCurrentNativeProgress();

			await Promise.resolve();
			expect(mocks.progress).toHaveBeenCalledTimes(2);
			mocks.authorizationChanged?.({ ...SIGNED_OUT_STATE, status });

			expect(provider.getCached(SUPPORTED_SHORTCUT_ID)).toBeUndefined();
			expect(appData.details.achievements).toBeUndefined();
			expect(client.getQueryData(key)).toBeUndefined();

			const newResponse = {
				...LOCKED_RETRO_ACHIEVEMENTS_RESPONSE,
				Achievements: {
					123: {
						...LOCKED_RETRO_ACHIEVEMENTS_RESPONSE.Achievements[123],
						Title: "New account",
					},
				},
			};

			mocks.progress.mockResolvedValue(newResponse);
			const current = await provider.getAchievements(SUPPORTED_SHORTCUT_ID);

			pending.resolve(RETRO_ACHIEVEMENTS_RESPONSE);
			await expect(request).rejects.toMatchObject({ name: "AbortError" });
			expect(provider.getCached(SUPPORTED_SHORTCUT_ID)).toBe(current);
			expect(current?.platformAchievements[0]).toMatchObject({
				achieved: false,
				name: "New account",
			});

			await vi.advanceTimersByTimeAsync(1);
			expect(appData.details.achievements).toBeUndefined();
		},
	);
});

afterEach(() => {
	endIntegrationSession();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("SteamYourStuffAchievementsPatcher eligibility", () => {
	it("passes an unsupported shortcut through every achievement entrypoint", async () => {
		await installPatcher();

		expect(invoke("GetAchievements", [UNSUPPORTED_SHORTCUT_ID])).toBe(
			mocks.callOriginal,
		);

		expect(invoke("GetMyAchievementsForApp", [UNSUPPORTED_SHORTCUT_ID])).toBe(
			mocks.callOriginal,
		);

		expect(
			invoke("GetFriendAchievementsForApp", [UNSUPPORTED_SHORTCUT_ID]),
		).toBe(mocks.callOriginal);

		expect(
			invoke("GetGameAchievements", [
				undefined,
				{ appid: UNSUPPORTED_SHORTCUT_ID, language: "english" },
			]),
		).toBe(mocks.callOriginal);

		expect(
			invoke("GetGlobalAchievementPercentages", [
				undefined,
				{ appid: UNSUPPORTED_SHORTCUT_ID },
			]),
		).toBe(mocks.callOriginal);

		expect(
			invoke("GetUserAchievements", [
				undefined,
				{ appid: UNSUPPORTED_SHORTCUT_ID, steamid: ACTIVITY_STEAM_ID },
			]),
		).toBe(mocks.callOriginal);
	});

	it("passes a supported non-shortcut through", async () => {
		mocks.isAppShortcut.mockReturnValue(false);
		mocks.isSupported.mockReturnValue(true);
		await installPatcher();

		expect(invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID])).toBe(
			mocks.callOriginal,
		);
	});

	it("serves supported shortcuts", async () => {
		const mapped = {
			details: {
				nAchieved: 1,
				nTotal: 1,
				vecAchievedHidden: [],
				vecHighlight: [],
				vecUnachieved: [],
			},
			platformAchievements: [],
			platformAchievementsById: new Map(),
			rgAchievements: [{ strID: "earned" }],
		};

		mocks.isSupported.mockReturnValue(true);
		mocks.getCached.mockReturnValue(mapped);
		mocks.getAchievements.mockResolvedValue(mapped);
		const patcher = await installPatcher();

		expect(invoke("GetAchievements", [SUPPORTED_SHORTCUT_ID])).toBe(
			mapped.details,
		);

		await expect(
			invoke("GetMyAchievementsForApp", [SUPPORTED_SHORTCUT_ID]),
		).resolves.toEqual({
			data: { rgAchievements: mapped.rgAchievements },
			result: 1,
		});

		await expect(
			invoke("GetFriendAchievementsForApp", [SUPPORTED_SHORTCUT_ID]),
		).resolves.toEqual({
			data: { rgAchievements: [] },
			result: 1,
		});

		patcher.unMount();
	});
});

describe("SteamYourStuffAchievementsPatcher native Your Stuff queries", () => {
	it("rejects unavailable metadata and returns an empty native schema after recovery", async () => {
		mocks.isSupported.mockReturnValue(true);
		const patcher = await installPatcher();

		await expect(
			invoke("GetGameAchievements", [
				undefined,
				{ appid: SUPPORTED_SHORTCUT_ID },
			]),
		).rejects.toBeInstanceOf(Error);

		mocks.getAchievements.mockResolvedValue(MAPPED_ACHIEVEMENTS);
		const response = await invoke("GetGameAchievements", [
			undefined,
			{ appid: SUPPORTED_SHORTCUT_ID },
		]);

		expect(requireHandled(response).Body().toObject()).toEqual({
			achievements: [],
		});

		patcher.unMount();
	});

	it("resets managed query data on account change without clearing unrelated query data", async () => {
		const client = createClient();
		const managedKey = CURRENT_USER_ACHIEVEMENTS_KEY;
		const unrelatedAppKey = [
			"achievements",
			UNSUPPORTED_SHORTCUT_ID,
			"schema_v2",
		];
		const unrelatedAreaKey = ["friends", SUPPORTED_SHORTCUT_ID];

		client.setQueryData(managedKey, { achievements: ["old account"] });
		client.setQueryData(unrelatedAppKey, { achievements: ["other app"] });
		client.setQueryData(unrelatedAreaKey, { friends: ["unrelated area"] });
		mocks.queryClient = client;
		mocks.isSupported.mockImplementation(
			(appId) => appId === SUPPORTED_SHORTCUT_ID,
		);

		mocks.getAchievements.mockResolvedValue(MAPPED_ACHIEVEMENTS);
		const patcher = await installPatcher();

		await invoke("GetUserAchievements", [
			undefined,
			{ appid: SUPPORTED_SHORTCUT_ID, steamid: ACTIVITY_STEAM_ID },
		]);

		invalidateProvider();

		expect(client.getQueryData(managedKey)).toBeUndefined();
		expect(client.getQueryData(unrelatedAppKey)).toEqual({
			achievements: ["other app"],
		});

		expect(client.getQueryData(unrelatedAreaKey)).toEqual({
			friends: ["unrelated area"],
		});

		patcher.unMount();
	});

	it("repairs badge URLs without replacing native schema metadata", async () => {
		const client = createClient();
		const key = ["achievements", SUPPORTED_SHORTCUT_ID, "schema"];
		const nativeSchema = {
			language: "french",
			schema_hash: 17,
			groups: [
				{
					id: 0,
					name: "Jeu de base",
					achievements: [
						{
							api_name: "earned",
							icon_achieved:
								"https://steam.test/https://badges.test/earned.png",
							icon_unachieved:
								"https://steam.test/https://badges.test/locked.png",
							min_progress: 1,
							max_progress: 10,
						},
					],
				},
			],
		};

		mocks.queryClient = client;
		mocks.isSupported.mockReturnValue(true);
		mocks.getCached.mockReturnValue(MAPPED_BADGE_ACHIEVEMENTS);
		mocks.getAchievements.mockResolvedValue(MAPPED_BADGE_ACHIEVEMENTS);
		const patcher = await installPatcher();

		await invoke("GetGameAchievements", [
			undefined,
			{ appid: SUPPORTED_SHORTCUT_ID },
		]);

		client.succeedQuery(key, nativeSchema);

		expect(client.getQueryData(key)).toEqual({
			language: "french",
			schema_hash: 17,
			groups: [
				{
					id: 0,
					name: "Jeu de base",
					achievements: [
						{
							api_name: "earned",
							icon_achieved: BADGE_ACHIEVEMENT.unlocked_icon,
							icon_unachieved: BADGE_ACHIEVEMENT.icon,
							min_progress: 1,
							max_progress: 10,
						},
					],
				},
			],
		});

		expect(steamIntegrationStore.session.get()?.achievementArtwork).toEqual({
			state: "installed",
		});

		patcher.unMount();
	});

	it("keeps badge URLs intact when Steam resolves the cached schema for display", async () => {
		const appId = SUPPORTED_SHORTCUT_ID;
		const { icon, unlocked_icon: unlockedIcon } = BADGE_ACHIEVEMENT;

		mocks.isSupported.mockImplementation((id) => id === appId);
		const patcher = await installPatcher();

		expect(invoke("BuildCachedAchievementIconURL", [appId, icon])).toBe(icon);
		expect(invoke("BuildCachedAchievementIconURL", [appId, unlockedIcon])).toBe(
			unlockedIcon,
		);

		expect(invoke("BuildCachedAchievementIconURL", [appId, "steam.jpg"])).toBe(
			mocks.callOriginal,
		);

		expect(
			invoke("BuildCachedAchievementIconURL", [UNSUPPORTED_SHORTCUT_ID, icon]),
		).toBe(mocks.callOriginal);

		mocks.isAppShortcut.mockReturnValue(false);
		expect(invoke("BuildCachedAchievementIconURL", [appId, icon])).toBe(
			mocks.callOriginal,
		);

		patcher.unMount();
	});

	it.each([
		{ expected: "degraded", hasUrlBuilder: false },
		{ expected: "installed", hasUrlBuilder: true },
	])(
		"reports $expected for v2 badge URLs without changing the cache",
		async ({ expected, hasUrlBuilder }) => {
			if (!hasUrlBuilder) {
				Object.assign(window, { urlStore: {} });
			}

			const appId = SUPPORTED_SHORTCUT_ID;
			const key = ["achievements", appId, "schema_v2"];
			const client = createClient();
			const { icon, unlocked_icon: unlockedIcon } = BADGE_ACHIEVEMENT;
			const schema = {
				appid: appId,
				groups: [
					{
						achievements: [
							{
								api_name: "earned",
								archived: false,
								description: BADGE_ACHIEVEMENT.description,
								groupid: 0,
								hidden: false,
								icon_achieved: unlockedIcon,
								icon_unachieved: icon,
								internal_key: 1,
								name: BADGE_ACHIEVEMENT.name,
							},
						],
						archived: false,
						developeronly: false,
						dlcappid: 0,
						id: 0,
						ispublic: true,
						order: -1,
					},
				],
				language: "english",
				schema_hash: 0,
				schema_version: 0,
			};

			mocks.isSupported.mockImplementation((id) => id === appId);
			mocks.getCached.mockReturnValue(MAPPED_BADGE_ACHIEVEMENTS);
			mocks.getAchievements.mockResolvedValue(MAPPED_BADGE_ACHIEVEMENTS);
			const patcher = await installPatcher();

			expect(steamIntegrationStore.session.get()).toMatchObject({
				achievementArtwork: { state: "degraded" },
				achievements: { state: "installed" },
			});

			mocks.queryClient = client;
			await invoke("GetGameAchievements", [undefined, { appid: appId }]);

			expectUncheckedArtwork("Open the achievements");

			client.succeedQuery(key, { ...schema, groups: [] });
			const unchecked = steamIntegrationStore.session.get()?.achievementArtwork;

			expectUncheckedArtwork("no provider badge images");

			client.setQueryData(key, schema);
			expect(steamIntegrationStore.session.get()?.achievementArtwork).toEqual(
				unchecked,
			);

			client.succeedQuery(key, schema);
			const artwork = steamIntegrationStore.session.get()?.achievementArtwork;

			expect(artwork).toMatchObject({ state: expected });
			expect(client.getQueryData(key)).toMatchObject({
				groups: [
					{
						achievements: [
							{ icon_achieved: unlockedIcon, icon_unachieved: icon },
						],
					},
				],
			});

			patcher.unMount();
		},
	);

	it("clears invalidated native query data on unload after support changes", async () => {
		const client = createClient();
		const key = ["achievements", SUPPORTED_SHORTCUT_ID, "schema_v2"];

		client.setQueryData(key, { achievements: ["old account"] });
		mocks.queryClient = client;
		mocks.isSupported.mockReturnValue(true);
		const patcher = await installPatcher();

		mocks.isSupported.mockReturnValue(false);
		patcher.unMount();

		expect(client.getQueryData(key)).toBeUndefined();
	});

	it("serves unlocked and locked RetroAchievements to the linked Steam account", async () => {
		const platformAchievements = [
			{
				achieved: true,
				description: "Earned description",
				global_percent: 50,
				hidden: false,
				icon: "https://example.test/earned-locked.png",
				id: "earned",
				name: "Earned",
				unlock_time: 1_700_000_000,
				unlocked_icon: "https://example.test/earned.png",
			},
			{
				achieved: false,
				description: "Locked description",
				global_percent: 25,
				hidden: false,
				icon: "https://example.test/locked.png",
				id: "locked",
				name: "Locked",
				unlock_time: 0,
			},
		];
		const mapped = {
			details: {
				nAchieved: 1,
				nTotal: 2,
				vecAchievedHidden: [],
				vecHighlight: [],
				vecUnachieved: [],
			},
			platformAchievements,
			platformAchievementsById: new Map(
				platformAchievements.map((achievement) => [
					achievement.id,
					achievement,
				]),
			),
			rgAchievements: [],
		};

		mocks.isSupported.mockReturnValue(true);
		mocks.getAchievements.mockResolvedValue(mapped);
		const patcher = await installPatcher();

		const schema = await invoke("GetGameAchievements", [
			undefined,
			{ appid: SUPPORTED_SHORTCUT_ID, language: "english" },
		]);
		const user = await invoke("GetUserAchievements", [
			undefined,
			{ appid: SUPPORTED_SHORTCUT_ID, steamid: ACTIVITY_STEAM_ID },
		]);

		const schemaResponse = requireHandled(schema);
		const userResponse = requireHandled(user);

		expect(schemaResponse.GetEResult()).toBe(1);
		expect(schemaResponse.Hdr().transport_error()).toBe(0);
		expect(schemaResponse.Body().toObject()).toEqual({
			achievements: [
				{
					archived: false,
					groupid: 0,
					hidden: false,
					icon: "https://example.test/earned.png",
					icon_gray: "https://example.test/earned-locked.png",
					internal_key: 1,
					internal_name: "earned",
					localized_desc: "Earned description",
					localized_name: "Earned",
				},
				{
					archived: false,
					groupid: 0,
					hidden: false,
					icon: "https://example.test/locked.png",
					icon_gray: "https://example.test/locked.png",
					internal_key: 2,
					internal_name: "locked",
					localized_desc: "Locked description",
					localized_name: "Locked",
				},
			],
		});

		expect(
			userResponse
				.Body()
				.achievements()
				.map((achievement) => ({
					internal_key: achievement.internal_key(),
					unlock_time: achievement.unlock_time(),
					unlocked: achievement.unlocked(),
				})),
		).toEqual([
			{ internal_key: 1, unlock_time: 1_700_000_000, unlocked: true },
			{ internal_key: 2, unlock_time: 0, unlocked: false },
		]);

		expect(
			userResponse
				.Body()
				.groups()
				.map((group) => ({
					completed_achievements: group.completed_achievements(),
					groupid: group.groupid(),
					is_achievable: group.is_achievable(),
				})),
		).toEqual([{ completed_achievements: 1, groupid: 0, is_achievable: true }]);

		expect(userResponse.Hdr().transport_error()).toBe(0);
		expect(
			invoke("GetUserAchievements", [
				undefined,
				{ appid: SUPPORTED_SHORTCUT_ID, steamid: "76561198000000001" },
			]),
		).toBe(mocks.callOriginal);

		patcher.unMount();
	});
});
