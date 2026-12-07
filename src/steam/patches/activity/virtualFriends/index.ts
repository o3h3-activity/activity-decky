import { callOriginal, replacePatch } from "@decky/ui";
import { LifetimeScope } from "@steam/lifetimeScope";
import { FriendStore } from "@steam/proxy/friendStore";
import {
	DEPENDENCY_POLL_INTERVAL_MS,
	DEPENDENCY_READY_TIMEOUT_MS,
	waitForDependency,
} from "@steam/waitForDependency";
import type { FriendState, SteamFriendStore } from "@typings/friendStore";
import type { ActivityFriend } from "@typings/virtualFriend";
import { isObjectLike } from "@utils/isObjectLike";
import { getAccountId, isSteamId, parseSteamId } from "../steamId";
import { createActivityFriendState } from "./friendState";

function isFriendState(value: unknown): value is FriendState {
	return isObjectLike(value);
}

/**
 * Gives Steam names and avatars for Activity users who are not Steam friends.
 *
 * Activity cards resolve their authors through `GetFriendState`, which can
 * receive either an account ID or a SteamID object. Registered users are
 * indexed by both account ID and full SteamID to support these lookups.
 *
 * The original lookup always runs first. If it returns an actual Steam
 * friend (`is_friend`), that state wins. Otherwise a registered Activity
 * user's details are returned without adding them to the Steam friends list.
 */
export class VirtualFriendPatcher {
	private readonly scope = new LifetimeScope(
		"ActivityFriends",
		"activityAuthors",
	);

	private readonly friendsByAccountId = new Map<number, ActivityFriend>();
	private readonly friendsBySteamId = new Map<string, ActivityFriend>();
	private installed = false;

	constructor() {
		this.scope.addDisposer(() => {
			this.friendsByAccountId.clear();
			this.friendsBySteamId.clear();
		});

		this.scope.installGuarded(() => this.installPatches());
	}

	public get isInstalled(): boolean {
		return this.installed && !this.scope.signal.aborted;
	}

	public register(friend: ActivityFriend): boolean {
		if (this.scope.signal.aborted) {
			return false;
		}

		const previous = this.friendsBySteamId.get(friend.steamId);

		if (
			previous &&
			previous.nickname === friend.nickname &&
			previous.avatarUrl === friend.avatarUrl
		) {
			return false;
		}

		this.friendsBySteamId.set(friend.steamId, friend);
		this.friendsByAccountId.set(getAccountId(BigInt(friend.steamId)), friend);

		return true;
	}

	private async installPatches(): Promise<void> {
		const friendStore = await waitForDependency(
			this.scope,
			() => FriendStore.getFriendStore(),
			DEPENDENCY_POLL_INTERVAL_MS,
			DEPENDENCY_READY_TIMEOUT_MS,
		);

		if (!friendStore) {
			this.scope.reportInstallation({
				detail: "Steam’s friend store wasn’t found.",
				state: "unavailable",
			});

			this.unMount();

			return;
		}

		this.patchFriendState(friendStore);
		this.installed = true;
		this.scope.reportInstallation({ state: "installed" });
	}

	private patchFriendState(friendStore: SteamFriendStore): void {
		const patch = replacePatch(
			friendStore,
			"GetFriendState",
			(args: unknown[]) => {
				const friend = this.getFriend(args[0]);

				if (!friend) {
					return callOriginal;
				}

				const state: unknown = Reflect.apply(patch.original, friendStore, args);

				if (!isFriendState(state) || state.is_friend) {
					return state;
				}

				return createActivityFriendState(
					state,
					friend,
					isSteamId(args[0]) ? args[0] : undefined,
				);
			},
		);

		this.scope.add(patch);
	}

	private getFriend(value: unknown): ActivityFriend | undefined {
		if (typeof value === "number") {
			return this.friendsByAccountId.get(value);
		}

		let steamId: bigint | undefined;

		if (typeof value === "string") {
			steamId = parseSteamId(value);
		} else if (isSteamId(value)) {
			steamId = parseSteamId(value.ConvertTo64BitString());
		}

		return steamId ? this.friendsBySteamId.get(steamId.toString()) : undefined;
	}

	public unMount(): void {
		this.scope.unMount();
	}
}
