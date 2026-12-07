import type { Games } from "@steam/games";
import type { ShortcutClanRegistry } from "@steam/patches/shortcuts/clanIdentity";
import { SteamAjaxRequest } from "@steam/proxy/steamAjaxRequest";
import { isNil } from "es-toolkit";
import { type RedirectRoute, SteamRequestPatcher } from "./requestPatcher";

/**
 * Hooks the shared `window.steamAjaxRequest` client's GET method.
 *
 * Unlike Axios, this client returns the decoded body directly. For example,
 * the community-feed caller reads `response.hub`, not `response.data.hub`.
 * Route results need no extra wrapper here.
 */
export class SteamAjaxRequestPatcher extends SteamRequestPatcher {
	constructor(
		routes: readonly RedirectRoute[],
		shortcutClans: ShortcutClanRegistry,
		games: Games,
	) {
		super(
			routes,
			{ integration: "gameDetails", owner: "SteamAjaxRequestPatcher" },
			shortcutClans,
			games,
		);

		const steamAjaxRequest = SteamAjaxRequest.getSteamAjaxRequest();

		if (isNil(steamAjaxRequest)) {
			this.scope.reportInstallation({
				detail: "Steam’s shared request client wasn’t found.",
				state: "unavailable",
			});

			return;
		}

		this.patchGet(steamAjaxRequest);
		this.scope.reportInstallation({ state: "installed" });
	}
}
