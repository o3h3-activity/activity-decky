import type { deleteComment, postComment } from "@api/activity";
import type { ApiResult } from "@api/rpc/result";
import { type callOriginal, findVar, type replacePatch } from "@decky/ui";
import { EResult } from "@decky/ui/dist/globals/steam-client/shared";
import { afterPatch } from "@decky/ui/dist/utils/patcher.js";
import type { Games } from "@steam/games";
import { GameRelease } from "@steam/games/game";
import type { RpcResponse } from "@steam/patches/rpcResponse";
import type { AppActivityStore } from "@steam/proxy/appActivityStore";
import type { AppStore } from "@steam/proxy/appStore";
import type { PlayerService } from "@steam/proxy/playerService";
import { steamIntegrationStore } from "@stores/steamIntegration";
import { startTestIntegrationSession } from "@stores/steamIntegration.testing";
import { showErrorToast } from "@ui/toasts";
import type logger from "@utils/logger";
import { beforeEach, describe, expect, it, vi } from "vitest";

type DeckyUiModule = {
	afterPatch: typeof afterPatch;
	callOriginal: typeof callOriginal;
	findVar: typeof findVar;
	replacePatch: typeof replacePatch;
	sleep: () => Promise<void>;
};
type SharedModule = { EResult: typeof EResult };
type AppActivityStoreModule = { AppActivityStore: typeof AppActivityStore };
type AppStoreModule = { AppStore: typeof AppStore };
type PlayerServiceModule = { PlayerService: typeof PlayerService };
type LoggerModule = { default: typeof logger };
type PatchCallback = (args: unknown[]) => unknown;

class ModalManager {
	constructor(private readonly close: () => void) {}

	ShowModalInternal(_element: unknown): { Close: () => void } {
		return { Close: this.close };
	}

	ShowLegacyPopupModal(
		_title: string,
		_element: unknown,
	): { Close: () => void } {
		return { Close: this.close };
	}
}

const mocks = vi.hoisted(() => {
	const callbacks = new Map<string, PatchCallback>();

	return {
		callbacks,
		callOriginal: Symbol("callOriginal"),
		deleteComment: vi.fn<typeof deleteComment>(),
		getCurrentUserSteamId:
			vi.fn<(typeof AppActivityStore)["getCurrentUserSteamId"]>(),
		getPlayerService: vi.fn<() => unknown>(() => ({
			DeletePostedStatus: vi.fn<() => unknown>(),
			GetPostedStatus: vi.fn<() => unknown>(),
			PostStatusToFriends: vi.fn<() => unknown>(),
		})),
		getRelease: vi.fn<Games["getRelease"]>(),
		isAppShortcut: vi.fn<(appId: number) => boolean>(() => true),
		isSupported: vi.fn<(appId: number) => boolean>(() => false),
		postComment: vi.fn<typeof postComment>(),
		unpatch: vi.fn<() => void>(),
	};
});

vi.mock(import("@api/activity"), () => ({
	deleteComment: mocks.deleteComment,
	postComment: mocks.postComment,
}));

vi.mock(import("@api/rpc/result"), () => ({
	isSignInError: vi.fn<() => boolean>(() => false),
}));

vi.mock(
	import("@decky/ui"),
	() =>
		({
			afterPatch: (...args: Parameters<typeof afterPatch>) =>
				afterPatch(...args),
			callOriginal: mocks.callOriginal,
			findVar: vi.fn<typeof findVar>((predicate) =>
				[ModalManager].find(predicate),
			),
			replacePatch: vi.fn<
				(
					target: unknown,
					method: string,
					callback: PatchCallback,
				) => {
					original: () => unknown;
					unpatch: () => void;
				}
			>((_target: unknown, method: string, callback: PatchCallback) => {
				mocks.callbacks.set(method, callback);

				return { original: vi.fn<() => unknown>(), unpatch: mocks.unpatch };
			}),
			sleep: vi.fn<() => Promise<void>>(() => Promise.resolve()),
		}) as unknown as DeckyUiModule,
);

vi.mock(
	import("@decky/ui/dist/globals/steam-client/shared"),
	() => ({ EResult: { Fail: 2, OK: 1 } }) as unknown as SharedModule,
);

vi.mock(
	import("@steam/proxy/appActivityStore"),
	() =>
		({
			AppActivityStore: {
				getCurrentUserSteamId: mocks.getCurrentUserSteamId,
			},
		}) as unknown as AppActivityStoreModule,
);

vi.mock(
	import("@steam/proxy/appStore"),
	() =>
		({
			AppStore: { isAppShortcut: mocks.isAppShortcut },
		}) as unknown as AppStoreModule,
);

vi.mock(
	import("@steam/proxy/playerService"),
	() =>
		({
			PlayerService: { getPlayerService: mocks.getPlayerService },
		}) as unknown as PlayerServiceModule,
);

vi.mock(import("@ui/toasts"), () => ({
	showErrorToast: vi.fn<typeof showErrorToast>(),
}));

vi.mock(
	import("@utils/logger"),
	() =>
		({
			default: { error: vi.fn<(...args: unknown[]) => void>() },
		}) as unknown as LoggerModule,
);

import { UserStatusPatcher } from ".";

const APP_ID = 123;
const STEAM_ID = "76561198000000000";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.callbacks.clear();
	mocks.deleteComment.mockReset();
	mocks.isAppShortcut.mockReturnValue(true);
	mocks.getRelease.mockReset();
});

describe("UserStatusPatcher", () => {
	it("keeps comment actions installed when Steam's delete modal manager is missing", async ({
		onTestFinished,
	}) => {
		onTestFinished(startTestIntegrationSession());
		vi.mocked(findVar).mockReturnValueOnce(undefined);
		mocks.getRelease.mockResolvedValue(
			GameRelease.fromAnswer({
				appId: APP_ID,
				gameId: "game",
				releaseId: "release",
				releaseRevisionId: "revision",
			}),
		);

		mocks.deleteComment.mockResolvedValue({
			// oxlint-disable-next-line unicorn/no-null -- A successful delete has a null response body.
			data: null,
			ok: true,
		});

		const patcher = new UserStatusPatcher({
			getRelease: mocks.getRelease,
			isSupported: mocks.isSupported,
		} as unknown as Games);

		onTestFinished(() => patcher.unMount());

		await vi.waitFor(() =>
			expect(steamIntegrationStore.session.get()).toMatchObject({
				statusActions: { state: "installed" },
				statusDeleteConfirmation: {
					detail: "Steam’s modal manager wasn’t found.",
					state: "unavailable",
				},
			}),
		);

		patcher.register({
			accountId: 1,
			appId: APP_ID,
			commentId: "comment",
			ownedByCurrentUser: true,
			postId: "post",
			statusText: "Hello",
			steamId: "steam",
		});

		await mocks.callbacks.get("DeletePostedStatus")?.([
			undefined,
			{
				Body() {
					return { postid: () => "post" };
				},
			},
		]);

		expect(mocks.deleteComment).toHaveBeenCalledExactlyOnceWith(
			"game",
			"release",
			"revision",
			"comment",
		);
	});

	it("reports a synchronous delete confirmation installation failure", async ({
		onTestFinished,
	}) => {
		onTestFinished(startTestIntegrationSession());
		vi.mocked(findVar).mockImplementationOnce(() => {
			throw new Error("Steam internals");
		});

		const patcher = new UserStatusPatcher({
			getRelease: mocks.getRelease,
			isSupported: mocks.isSupported,
		} as unknown as Games);

		onTestFinished(() => patcher.unMount());

		await vi.waitFor(() =>
			expect(steamIntegrationStore.session.get()).toMatchObject({
				statusActions: { state: "unavailable" },
				statusDeleteConfirmation: {
					detail: "Steam’s modal manager couldn’t be patched.",
					state: "unavailable",
				},
			}),
		);
	});

	it("passes unsupported shortcut posts through to Steam without calling Activity", async () => {
		const patcher = new UserStatusPatcher({
			getRelease: vi.fn<Games["getRelease"]>(),
			isSupported: mocks.isSupported,
		} as unknown as Games);

		await vi.waitFor(() =>
			expect(mocks.callbacks.get("PostStatusToFriends")).toBeTypeOf("function"),
		);

		const result = mocks.callbacks.get("PostStatusToFriends")?.([
			undefined,
			{
				Body() {
					return { appid: () => APP_ID, status_text: () => "Hello" };
				},
			},
		]);

		expect(result).toBe(mocks.callOriginal);
		expect(mocks.postComment).not.toHaveBeenCalled();
		patcher.unMount();
	});

	it("sends the current Steam ID and reports an Activity account mismatch", async ({
		onTestFinished,
	}) => {
		mocks.isSupported.mockReturnValueOnce(true);
		mocks.getCurrentUserSteamId.mockReturnValueOnce(STEAM_ID);

		mocks.getRelease.mockResolvedValue(
			GameRelease.fromAnswer({
				appId: APP_ID,
				gameId: "game",
				releaseId: "release",
				releaseRevisionId: "revision",
			}),
		);

		mocks.postComment.mockResolvedValueOnce({
			error: "accountMismatch",
			ok: false,
			status: 0,
		});

		const patcher = new UserStatusPatcher({
			getRelease: mocks.getRelease,
			isSupported: mocks.isSupported,
		} as unknown as Games);

		onTestFinished(() => patcher.unMount());

		const postStatus = await vi.waitUntil(() =>
			mocks.callbacks.get("PostStatusToFriends"),
		);

		const result = (await postStatus([
			undefined,
			{
				Body() {
					return { appid: () => APP_ID, status_text: () => "Hello" };
				},
			},
		])) as RpcResponse<unknown>;

		expect(mocks.postComment).toHaveBeenCalledExactlyOnceWith(
			"game",
			"release",
			"revision",
			"Hello",
			STEAM_ID,
		);

		expect(result.GetEResult()).toBe(EResult.Fail);
		expect(showErrorToast).toHaveBeenCalledExactlyOnceWith(
			"Your Activity account is linked to a different Steam account.",
		);
	});

	it("does not delete a shortcut comment whose Activity release is unpublished", async () => {
		mocks.getRelease.mockResolvedValue(
			GameRelease.fromAnswer({
				appId: APP_ID,
				gameId: "game",
				// oxlint-disable-next-line unicorn/no-null -- The catalog reports an unpublished release as null.
				releaseId: null,
				releaseRevisionId: "revision",
			}),
		);

		const patcher = new UserStatusPatcher({
			getRelease: mocks.getRelease,
			isSupported: mocks.isSupported,
		} as unknown as Games);

		await vi.waitFor(() =>
			expect(mocks.callbacks.get("DeletePostedStatus")).toBeTypeOf("function"),
		);

		patcher.register({
			accountId: 1,
			appId: APP_ID,
			commentId: "comment",
			ownedByCurrentUser: true,
			postId: "post",
			statusText: "Hello",
			steamId: "steam",
		});

		await mocks.callbacks.get("DeletePostedStatus")?.([
			undefined,
			{
				Body() {
					return { postid: () => "post" };
				},
			},
		]);

		expect(mocks.getRelease).toHaveBeenCalledExactlyOnceWith(APP_ID);
		expect(mocks.deleteComment).not.toHaveBeenCalled();
		patcher.unMount();
	});

	it.each(["inline", "popout"])(
		"closes the %s confirmation only after Activity deletes the comment",
		async (mode) => {
			mocks.getRelease.mockResolvedValue(
				GameRelease.fromAnswer({
					appId: APP_ID,
					gameId: "game",
					releaseId: "release",
					releaseRevisionId: "revision",
				}),
			);

			const deletion = Promise.withResolvers<ApiResult>();

			mocks.deleteComment
				.mockResolvedValueOnce({ error: "httpError", ok: false, status: 500 })
				.mockReturnValueOnce(deletion.promise);

			const patcher = new UserStatusPatcher({
				getRelease: mocks.getRelease,
				isSupported: mocks.isSupported,
			} as unknown as Games);

			try {
				const deleteStatus = await vi.waitUntil(() =>
					mocks.callbacks.get("DeletePostedStatus"),
				);

				patcher.register({
					accountId: 1,
					appId: APP_ID,
					commentId: "comment",
					ownedByCurrentUser: true,
					postId: "123",
					statusText: "Hello",
					steamId: "steam",
				});

				const close = vi.fn<() => void>();
				const manager = new ModalManager(close);
				const element = {
					props: { event: { GetUserStatus: () => ({ time: 123 }) } },
				};

				if (mode === "inline") {
					manager.ShowModalInternal(element);
				} else {
					manager.ShowLegacyPopupModal("Delete status", element);
				}

				const args = [undefined, { Body: () => ({ postid: () => "123" }) }];

				await deleteStatus(args);
				expect(mocks.deleteComment).toHaveBeenCalledOnce();
				expect(close).not.toHaveBeenCalled();

				const pending = deleteStatus(args);

				await vi.waitFor(() =>
					expect(mocks.deleteComment).toHaveBeenCalledTimes(2),
				);

				expect(close).not.toHaveBeenCalled();

				deletion.resolve({ data: undefined, ok: true });
				await pending;
				expect(close).toHaveBeenCalledOnce();
			} finally {
				patcher.unMount();
			}
		},
	);
});
