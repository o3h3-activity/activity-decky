import type { DeviceAuthorizationState } from "@api/account";
import { Game } from "@steam/games/game";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	authorizationChanged: undefined as
		| ((state: DeviceAuthorizationState) => void)
		| undefined,
	progress: vi.fn<(path: string) => Promise<unknown>>(),
	logger: {
		debug: vi.fn<(message: string) => void>(),
		error: vi.fn<() => void>(),
		info: vi.fn<() => void>(),
		isDebugEnabled: vi.fn<() => boolean>(() => false),
		once: { debug: vi.fn<() => void>() },
	},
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

vi.mock(import("@utils/logger"), () => ({ default: mocks.logger }) as never);

import { RetroAchievements } from "./retroAchievements";

const SHORTCUT_WITH_PATH = 10;
const SHORTCUT_WITHOUT_PATH = 20;
const SIGNED_IN: DeviceAuthorizationState = {
	accessTokensUrl: "",
	codeExpiresAt: 0,
	message: "",
	retroAchievementsLinked: true,
	retroAchievementsCredentialSync: true,
	status: "signedIn",
	tokenExpiresAt: "2999-01-01T00:00:00Z",
	userCode: "",
	verificationUri: "",
	verificationUriComplete: "",
};

const VIEW_READ = { revalidateIfStale: true };

const response = {
	Title: "A game",
	NumDistinctPlayers: 2,
	Achievements: {
		123: {
			BadgeName: "123",
			DateEarned: "2024-01-01 00:00:00",
			Description: "First trophy",
			DisplayOrder: 1,
			ID: 123,
			NumAwarded: 1,
			Title: "Explorer",
		},
	},
};

const lockedResponse = {
	...response,
	Achievements: {
		123: { ...response.Achievements[123], DateEarned: undefined },
	},
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.authorizationChanged = undefined;
	mocks.progress.mockReset();
	mocks.progress.mockResolvedValue(response);
});

describe("RetroAchievements progress freshness", () => {
	const PROGRESS_FRESHNESS_MS = 60_000;
	const REFRESH_FAILURE_DELAY_MS = 90_000;
	const RETRY_BACKOFF_MS = 60_000;
	let provider: RetroAchievements;

	beforeEach(() => {
		vi.useFakeTimers();
		mocks.progress.mockResolvedValueOnce(lockedResponse);
		provider = new RetroAchievements({
			get: async (appId) => Game.launching(appId, "/roms/current.iso"),
		});
	});

	afterEach(() => {
		provider.unMount();
		vi.useRealTimers();
	});

	it("shares a stale refresh without refreshing metadata-only reads", async () => {
		const now = Date.now();
		const refreshed = Promise.withResolvers<unknown>();

		mocks.progress.mockReturnValueOnce(refreshed.promise);

		const initial = await provider.getAchievements(SHORTCUT_WITH_PATH);

		expect(initial?.details).toMatchObject({ nAchieved: 0, nTotal: 1 });

		vi.setSystemTime(now + PROGRESS_FRESHNESS_MS - 1);
		const fresh = await provider.getAchievements(SHORTCUT_WITH_PATH, VIEW_READ);

		expect(fresh?.details.nAchieved).toBe(0);
		expect(mocks.progress).toHaveBeenCalledOnce();

		vi.setSystemTime(now + PROGRESS_FRESHNESS_MS);
		const metadata = await provider.getAchievements(SHORTCUT_WITH_PATH);

		expect(metadata?.details.nAchieved).toBe(0);
		expect(mocks.progress).toHaveBeenCalledOnce();

		const first = provider.getAchievements(SHORTCUT_WITH_PATH, VIEW_READ);
		const second = provider.getAchievements(SHORTCUT_WITH_PATH, VIEW_READ);

		await Promise.resolve();
		expect(mocks.progress).toHaveBeenCalledTimes(2);

		// Freshness starts when the response arrives, not when the refresh starts.
		vi.setSystemTime(now + PROGRESS_FRESHNESS_MS * 2);
		refreshed.resolve(response);
		await expect(first).resolves.toMatchObject({ details: { nAchieved: 1 } });
		await expect(second).resolves.toMatchObject({ details: { nAchieved: 1 } });

		const latest = await provider.getAchievements(
			SHORTCUT_WITH_PATH,
			VIEW_READ,
		);

		expect(latest?.details.nAchieved).toBe(1);
		expect(mocks.progress).toHaveBeenCalledTimes(2);
	});

	it.each([
		{
			failure: "returns unavailable data",
			reload: () => Promise.resolve(undefined),
			retry: { ...response, Achievements: {} },
			expected: { nAchieved: 0, nTotal: 0 },
		},
		{
			failure: "rejects",
			reload: () => Promise.reject(new Error("RA is unavailable")),
			retry: response,
			expected: { nAchieved: 1, nTotal: 1 },
		},
	])(
		"retains stale progress and backs off when a refresh $failure",
		async ({ reload, retry, expected }) => {
			const failureAt = Date.now() + REFRESH_FAILURE_DELAY_MS;
			const retryAt = failureAt + RETRY_BACKOFF_MS;
			const requestsBeforeRetry = 2;

			mocks.progress
				.mockImplementationOnce(reload)
				.mockResolvedValueOnce(retry);

			await provider.getAchievements(SHORTCUT_WITH_PATH);
			vi.setSystemTime(failureAt);

			const failed = await provider.getAchievements(
				SHORTCUT_WITH_PATH,
				VIEW_READ,
			);

			expect(failed?.details).toMatchObject({ nAchieved: 0, nTotal: 1 });
			expect(mocks.progress).toHaveBeenCalledTimes(requestsBeforeRetry);

			vi.setSystemTime(retryAt - 1);
			const backedOff = await provider.getAchievements(
				SHORTCUT_WITH_PATH,
				VIEW_READ,
			);

			expect(backedOff?.details).toMatchObject({ nAchieved: 0, nTotal: 1 });
			expect(mocks.progress).toHaveBeenCalledTimes(requestsBeforeRetry);

			vi.setSystemTime(retryAt);
			const recovered = await provider.getAchievements(
				SHORTCUT_WITH_PATH,
				VIEW_READ,
			);

			expect(recovered?.details).toMatchObject(expected);
			expect(mocks.progress).toHaveBeenCalledTimes(requestsBeforeRetry + 1);
		},
	);
});

describe("RetroAchievements game discovery", () => {
	it.each([false, true])(
		"maps the launched ROM's achievements with debug logging set to %s",
		async (debugEnabled) => {
			mocks.logger.isDebugEnabled.mockReturnValueOnce(debugEnabled);
			const provider = new RetroAchievements({
				get: async (appId) => Game.launching(appId, "/roms/current.iso"),
			});

			const achievements = await provider.getAchievements(SHORTCUT_WITH_PATH);

			expect(achievements?.details.nTotal).toBe(1);
			expect(achievements?.platformAchievements[0].name).toBe("Explorer");
			expect(mocks.progress).toHaveBeenCalledWith("/roms/current.iso");
			expect(
				mocks.logger.debug.mock.calls.some(([message]) =>
					message.includes("vecHighlight=Explorer"),
				),
			).toBe(debugEnabled);

			provider.unMount();
		},
	);

	it("does not request achievements when the shortcut launches no ROM", async () => {
		const provider = new RetroAchievements({ get: async () => undefined });

		const achievements = await provider.getAchievements(SHORTCUT_WITHOUT_PATH);

		expect(achievements).toBeUndefined();
		expect(mocks.progress).not.toHaveBeenCalled();
		provider.unMount();
	});

	it("loads metadata immediately after sign-in instead of retaining the missing-credential backoff", async () => {
		// oxlint-disable-next-line unicorn/no-null -- The backend returns null without session-issued RA credentials.
		mocks.progress.mockResolvedValueOnce(null);
		const provider = new RetroAchievements({
			get: async (appId) => Game.launching(appId, "/roms/current.iso"),
		});

		expect(await provider.getAchievements(SHORTCUT_WITH_PATH)).toBeUndefined();
		mocks.authorizationChanged?.(SIGNED_IN);
		const achievements = await provider.getAchievements(SHORTCUT_WITH_PATH);

		expect(achievements?.platformAchievements[0].name).toBe("Explorer");
		provider.unMount();
	});

	it("does not serve the previous account's cached progress after sign-out", async () => {
		const provider = new RetroAchievements({
			get: async (appId) => Game.launching(appId, "/roms/current.iso"),
		});

		const beforeSignOut = await provider.getAchievements(SHORTCUT_WITH_PATH);

		expect(beforeSignOut?.platformAchievements[0]).toMatchObject({
			achieved: true,
			name: "Explorer",
		});

		// oxlint-disable-next-line unicorn/no-null -- Signed-out sessions return no RA progress.
		mocks.progress.mockResolvedValue(null);
		mocks.authorizationChanged?.({ ...SIGNED_IN, status: "signedOut" });

		expect(await provider.getAchievements(SHORTCUT_WITH_PATH)).toBeUndefined();
		provider.unMount();
	});

	it("does not let an old account's in-flight progress replace the newly signed-in account's cache", async () => {
		const oldResponse = Promise.withResolvers<unknown>();
		const newResponse = {
			...response,
			Achievements: {
				123: {
					...response.Achievements[123],
					DateEarned: undefined,
					Title: "New account's trophy",
				},
			},
		};

		mocks.progress
			.mockReturnValueOnce(oldResponse.promise)
			.mockResolvedValueOnce(newResponse);

		const provider = new RetroAchievements({
			get: async (appId) => Game.launching(appId, "/roms/current.iso"),
		});
		const oldRequest = provider.getAchievements(SHORTCUT_WITH_PATH);

		await Promise.resolve();
		mocks.authorizationChanged?.(SIGNED_IN);
		const newRequest = provider.getAchievements(SHORTCUT_WITH_PATH);

		oldResponse.resolve(response);
		expect(await oldRequest).toBeUndefined();
		const achievements = await newRequest;

		expect(achievements?.platformAchievements[0]).toMatchObject({
			achieved: false,
			name: "New account's trophy",
			unlock_time: 0,
		});

		const cached = await provider.getAchievements(SHORTCUT_WITH_PATH);

		expect(cached?.platformAchievements[0].name).toBe("New account's trophy");

		provider.unMount();
	});
});
