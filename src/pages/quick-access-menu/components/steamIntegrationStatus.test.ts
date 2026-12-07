import {
	STEAM_INTEGRATIONS,
	type SteamIntegrationId,
	type SteamIntegrationSession,
	type SteamIntegrationStatus,
} from "@stores/steamIntegration";
import { describe, expect, it } from "vitest";
import {
	type IntegrationEntry,
	integrationEntries,
	summarizeIntegrations,
} from "./steamIntegrationStatus";

const INSTALLED = {
	state: "installed",
} as const satisfies SteamIntegrationStatus;
const SHORTCUT_TABS_MISSING = {
	detail: "Missing from Steam: GetGameID.",
	state: "unavailable",
} as const satisfies SteamIntegrationStatus;
const STEAM_PATCH_FAILURE = {
	detail: "Installing the patch threw an error.",
	state: "unavailable",
} as const satisfies SteamIntegrationStatus;

function entryOf(
	session: SteamIntegrationSession,
	id: SteamIntegrationId,
): IntegrationEntry | undefined {
	return integrationEntries(session).find((entry) => entry.id === id);
}

describe("derived Steam integration states", () => {
	it("keeps an unreported patch checking until what it requires fails", () => {
		expect(entryOf({}, "activityFeed")?.state).toBe("checking");
		expect(entryOf({ shortcutTabs: INSTALLED }, "activityFeed")?.state).toBe(
			"checking",
		);
	});

	it("blocks unreported patches along the chain of a failed requirement", () => {
		const session = { shortcutTabs: SHORTCUT_TABS_MISSING };

		expect(entryOf(session, "statusActions")).toMatchObject({
			detail: "Requires Shortcut tabs.",
			state: "blocked",
		});

		expect(entryOf(session, "statusDeleteConfirmation")).toMatchObject({
			detail: "Requires Activity comments.",
			state: "blocked",
		});

		expect(entryOf(session, "shortcutAppDetails")?.state).toBe("checking");
	});

	it("blocks achievement artwork while achievements are only partly patched", () => {
		expect(
			entryOf(
				{
					achievements: {
						detail: "Steam’s native achievement service wasn’t found.",
						state: "degraded",
					},
				},
				"achievementArtwork",
			)?.state,
		).toBe("blocked");
	});

	it("shows a patch's own report instead of deriving a block", () => {
		const own = {
			detail: "Steam’s modal manager couldn’t be patched.",
			state: "unavailable",
		} as const;

		expect(
			entryOf(
				{
					statusActions: STEAM_PATCH_FAILURE,
					statusDeleteConfirmation: own,
				},
				"statusDeleteConfirmation",
			),
		).toMatchObject(own);
	});
});

describe("Steam integration summary", () => {
	it("counts the failure behind blocked patches, not the patches it blocks", () => {
		const entries = integrationEntries({
			achievementArtwork: INSTALLED,
			achievements: INSTALLED,
			shortcutAppDetails: INSTALLED,
			shortcutTabs: SHORTCUT_TABS_MISSING,
		});

		expect(summarizeIntegrations(entries)).toStrictEqual({
			caption: `3 of ${STEAM_INTEGRATIONS.length} installed`,
			headline: "1 patch needs attention",
			state: "unavailable",
		});
	});

	it("looks healthy when the only open checks run on use", () => {
		const session: SteamIntegrationSession = {
			...Object.fromEntries(
				STEAM_INTEGRATIONS.map(({ id }) => [id, INSTALLED]),
			),
			achievementArtwork: {
				detail: "Open the achievements of a supported shortcut.",
				state: "notChecked",
			},
		};

		expect(summarizeIntegrations(integrationEntries(session))).toStrictEqual({
			caption: "Some checks run when used",
			headline: "No setup errors",
			state: "installed",
		});
	});
});
