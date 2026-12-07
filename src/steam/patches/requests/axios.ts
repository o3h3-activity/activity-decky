import { findModule } from "@decky/ui";
import type { Games } from "@steam/games";
import type { ShortcutClanRegistry } from "@steam/patches/shortcuts/clanIdentity";
import type { SteamAjaxRequestConfig } from "@typings/steamAjaxRequest";
import { isObjectLike } from "@utils/isObjectLike";
import logger from "@utils/logger";
import { isNil } from "es-toolkit";
import { type RedirectRoute, SteamRequestPatcher } from "./requestPatcher";

type AxiosLike = {
	CancelToken: unknown;
	create: unknown;
	defaults: unknown;
	get: (url: string, config?: SteamAjaxRequestConfig) => Promise<unknown>;
	isCancel: unknown;
	post: unknown;
};

function isAxiosLike(value: unknown): value is AxiosLike {
	if (
		isNil(value) ||
		(typeof value !== "function" && typeof value !== "object")
	) {
		return false;
	}

	const candidate = value as {
		CancelToken?: unknown;
		create?: unknown;
		defaults?: unknown;
		get?: unknown;
		isCancel?: unknown;
		post?: unknown;
	};

	return (
		typeof candidate.get === "function" &&
		typeof candidate.post === "function" &&
		typeof candidate.create === "function" &&
		typeof candidate.isCancel === "function" &&
		isObjectLike(candidate.defaults) &&
		(typeof candidate.CancelToken === "function" ||
			typeof candidate.CancelToken === "object") &&
		!isNil(candidate.CancelToken)
	);
}

/**
 * Redirects GET requests made through Steam's Axios instance.
 *
 * The module lookup checks Axios-specific methods and fields so it does not
 * pick an unrelated object with a `get` method. Route results are wrapped in
 * an Axios response because Steam's event loaders read `response.data`,
 * including `data.success` and `data.events`, rather than the body directly.
 */
export class SteamAxiosPatcher extends SteamRequestPatcher {
	constructor(
		routes: readonly RedirectRoute[],
		shortcutClans: ShortcutClanRegistry,
		games: Games,
	) {
		super(
			routes,
			{ integration: "announcementRequests", owner: "SteamAxiosPatcher" },
			shortcutClans,
			games,
		);

		this.patchAxios();
	}

	private patchAxios(): void {
		const axios = findModule(isAxiosLike) as AxiosLike | undefined;

		if (isNil(axios)) {
			this.scope.reportInstallation({
				detail: "Steam’s announcement request client wasn’t found.",
				state: "unavailable",
			});

			return;
		}

		logger.debug(`[${this.owner}] axios module found. Patching get.`);

		this.patchGet(axios, (data, config) => ({
			config,
			data,
			headers: {},
			status: 200,
			statusText: "OK",
		}));

		this.scope.reportInstallation({ state: "installed" });
	}
}
