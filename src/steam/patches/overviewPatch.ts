import { afterPatch, callOriginal, replacePatch } from "@decky/ui";
import {
	EAppType,
	type SteamAppOverview,
} from "@decky/ui/dist/globals/steam-client/App";
import type { Games } from "@steam/games";
import { LifetimeScope } from "@steam/lifetimeScope";
import { AppStore } from "@steam/proxy/appStore";
import type { DependencyLookup } from "@steam/waitForDependency";
import { STEAM_PATCH_INSTALL_FAILED } from "@stores/steamIntegration";
import type { AppOverviewPrototype } from "@typings/appStore";
import logger from "@utils/logger";
import { isNil } from "es-toolkit";

/** Steam's shortcut `GetPrimaryAppID` mask, not the local shortcut appid. */
const SHORTCUT_APP_ID_MASK = 4095;

/**
 * Opens the normal app-details sections for supported shortcuts.
 *
 * Steam's `GetSections` limits mods and shortcuts to "nonsteam", "notes",
 * and "screenshots". Returning false from `BIsModOrShortcut()` lets a
 * supported shortcut use the normal section list. Other patches supply
 * the data those sections need.
 *
 * Changing that check also affects launch IDs. `GetGameID()` would return
 * the appid instead of the shortcut's 64-bit `m_gameid`, which Steam passes
 * to `RunGame`. `GetPrimaryAppID()` would likewise stop extracting
 * `m_ulGameId.low & 4095`. Both methods are patched to keep their shortcut
 * behavior, using the unchanged `app_type` to identify shortcuts.
 *
 * The same check gates lazy icon requests and icon-state preservation.
 * App-store icon lookup and overview state hooks restore those shortcut
 * paths so configured icons load and survive overview updates.
 *
 * These overview and app-store hooks check `Games` support on each call.
 * Other apps keep their original behavior. `BIsShortcut()` is
 * left alone, but every caller of `BIsModOrShortcut()` sees the new result,
 * including the checks before loading game descriptions and associations.
 */
export class OverviewPatch {
	readonly name = "Overview";

	readonly installed: boolean;

	private readonly scope = new LifetimeScope("Overview", "shortcutTabs");

	constructor(private readonly games: Games) {
		try {
			this.installed = this.mount();
		} catch (error: unknown) {
			this.scope.reportInstallation(STEAM_PATCH_INSTALL_FAILED);
			this.unMount();

			throw error;
		}
	}

	private mount(): boolean {
		const appOverviewProto = OverviewPatch.getAppOverviewProto();

		if ("missing" in appOverviewProto) {
			this.scope.reportInstallation({
				detail: `Missing from Steam: ${appOverviewProto.missing.join(", ")}.`,
				state: "unavailable",
			});

			return false;
		}

		this.patchBIsModOrShortcut(appOverviewProto.found);
		this.patchGetGameID(appOverviewProto.found);
		this.patchGetPrimaryAppID(appOverviewProto.found);
		this.patchGetIconURLForApp();
		this.patchGetPreservedState(appOverviewProto.found);
		this.scope.reportInstallation({ state: "installed" });

		return true;
	}

	public static getAppOverviewProto(): DependencyLookup<AppOverviewPrototype> {
		const anyAvailableAppOverview = AppStore.getAnyAvailableAppOverview();

		if (isNil(anyAvailableAppOverview)) {
			return { missing: ["app overview"] };
		}

		const proto = Object.getPrototypeOf(
			anyAvailableAppOverview,
		) as null | Partial<AppOverviewPrototype>;

		if (isNil(proto)) {
			return { missing: ["AppOverview prototype"] };
		}

		const missingMethods = (
			[
				["BIsModOrShortcut", proto.BIsModOrShortcut],
				["GetGameID", proto.GetGameID],
				["GetPrimaryAppID", proto.GetPrimaryAppID],
				["GetPreservedState", proto.GetPreservedState],
			] as const
		).flatMap(([method, value]) =>
			typeof value === "function" ? [] : [method],
		);

		if (missingMethods.length > 0) {
			return { missing: missingMethods };
		}

		logger.debug(
			`\`AppOverview\` proto located. AppId used: \`${anyAvailableAppOverview.appid}\`.`,
		);

		return { found: proto as AppOverviewPrototype };
	}

	private patchBIsModOrShortcut(proto: AppOverviewPrototype): void {
		const games = this.games;

		this.scope.add(
			replacePatch(
				proto,
				"BIsModOrShortcut",
				function (this: SteamAppOverview) {
					if (
						this.app_type === EAppType.Shortcut &&
						games.isSupported(this.appid)
					) {
						logger.once.info(
							`[replacePatch][BIsModOrShortcut] Disable \`BIsModOrShortcut\` for \`${this.display_name}\` (${this.appid})`,
						);

						return false;
					}

					return callOriginal;
				},
			),
		);
	}

	private patchGetGameID(proto: AppOverviewPrototype): void {
		const games = this.games;

		this.scope.add(
			afterPatch(
				proto,
				"GetGameID",
				function (this: SteamAppOverview, _args: unknown[], ret: unknown) {
					if (
						this.app_type === EAppType.Shortcut &&
						games.isSupported(this.appid) &&
						!isNil(this.m_gameid)
					) {
						logger.once.debug(
							`[afterPatch][GetGameID] GetGameID pinned to shortcut gameid for appid=${this.appid}: ${this.m_gameid}`,
						);

						return this.m_gameid;
					}

					return ret;
				},
			),
		);
	}

	private patchGetPrimaryAppID(proto: AppOverviewPrototype): void {
		const games = this.games;

		this.scope.add(
			replacePatch(proto, "GetPrimaryAppID", function (this: SteamAppOverview) {
				if (
					this.app_type === EAppType.Shortcut &&
					games.isSupported(this.appid) &&
					this.m_ulGameId
				) {
					return SHORTCUT_APP_ID_MASK & this.m_ulGameId.low;
				}

				return callOriginal;
			}),
		);
	}

	private patchGetIconURLForApp(): void {
		const games = this.games;

		this.scope.add(
			afterPatch(
				window.appStore,
				"GetIconURLForApp",
				([overview]: SteamAppOverview[], ret: unknown) => {
					if (
						isNil(ret) &&
						overview?.app_type === EAppType.Shortcut &&
						games.isSupported(overview.appid) &&
						isNil(overview.icon_data)
					) {
						SteamClient.Apps.RequestIconDataForApp(overview.appid);
					}

					return ret;
				},
			),
		);
	}

	private patchGetPreservedState(proto: AppOverviewPrototype): void {
		const games = this.games;

		this.scope.add(
			afterPatch(
				proto,
				"GetPreservedState",
				function (this: SteamAppOverview, _args: unknown[], ret: unknown) {
					if (
						isNil(ret) &&
						this.app_type === EAppType.Shortcut &&
						games.isSupported(this.appid) &&
						!isNil(this.icon_data) &&
						this.icon_data.length > 0
					) {
						return {
							icon_data: this.icon_data,
							icon_data_format: this.icon_data_format,
						};
					}

					return ret;
				},
			),
		);
	}

	unMount(): void {
		this.scope.unMount();
	}
}
