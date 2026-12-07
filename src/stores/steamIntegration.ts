import { observable } from "@legendapp/state";

export const STEAM_INTEGRATION_GROUPS = [
	"library",
	"activity",
	"achievements",
	"announcements",
] as const;

export type SteamIntegrationGroup = (typeof STEAM_INTEGRATION_GROUPS)[number];

type SteamIntegrationDefinition<Id extends string> = Readonly<{
	group: SteamIntegrationGroup;
	id: Id;
	label: string;
	/** Shown as blocked when this integration reports anything but installed. */
	requires?: Id;
}>;

/** Checks that every `requires` names an integration in the same list. */
function defineIntegrations<const Id extends string>(
	integrations: readonly Readonly<{
		group: SteamIntegrationGroup;
		id: Id;
		label: string;
		requires?: NoInfer<Id>;
	}>[],
): readonly SteamIntegrationDefinition<Id>[] {
	return integrations;
}

export const STEAM_INTEGRATIONS = defineIntegrations([
	{ group: "library", id: "shortcutTabs", label: "Shortcut tabs" },
	{ group: "library", id: "shortcutAppDetails", label: "Shortcut app details" },
	{
		group: "library",
		id: "gameDetails",
		label: "Game and community pages",
		requires: "shortcutTabs",
	},
	{
		group: "activity",
		id: "activityFeed",
		label: "Activity feed",
		requires: "shortcutTabs",
	},
	{
		group: "activity",
		id: "statusActions",
		label: "Activity comments",
		requires: "shortcutTabs",
	},
	{
		group: "activity",
		id: "statusDeleteConfirmation",
		label: "Delete confirmation",
		requires: "statusActions",
	},
	{
		group: "activity",
		id: "activityAuthors",
		label: "Activity names and avatars",
		requires: "shortcutTabs",
	},
	{
		group: "activity",
		id: "friendsGameplay",
		label: "Friends’ playtime",
		requires: "shortcutTabs",
	},
	{ group: "achievements", id: "achievements", label: "Achievements" },
	{
		group: "achievements",
		id: "achievementArtwork",
		label: "Achievement artwork",
		requires: "achievements",
	},
	{
		group: "announcements",
		id: "announcementRequests",
		label: "Announcement details",
		requires: "shortcutTabs",
	},
	{
		group: "announcements",
		id: "announcementLookups",
		label: "Announcement lookups",
		requires: "shortcutTabs",
	},
	{
		group: "announcements",
		id: "announcementArtwork",
		label: "Announcement artwork",
		requires: "shortcutTabs",
	},
]);

export type SteamIntegrationId = (typeof STEAM_INTEGRATIONS)[number]["id"];

export type SteamIntegration = SteamIntegrationDefinition<SteamIntegrationId>;

export type SteamIntegrationStatus = Readonly<
	| {
			detail: string;
			state: "blocked" | "degraded" | "notChecked" | "unavailable";
	  }
	| { detail?: never; state: "installed" }
>;

export type SteamIntegrationSession = Readonly<
	Partial<Record<SteamIntegrationId, SteamIntegrationStatus>>
>;

export const STEAM_PATCH_INSTALL_FAILED = {
	detail:
		"Installing the patch threw an error. Details are in the Activity log.",
	state: "unavailable",
} satisfies SteamIntegrationStatus;

export const steamIntegrationStore = observable<{
	session: SteamIntegrationSession | undefined;
}>({ session: undefined });

let activeSession: AbortSignal | undefined;

/** Starts with no results and clears them when this Steam session ends. */
export function startSteamIntegrationSession(signal: AbortSignal): void {
	signal.throwIfAborted();
	activeSession = signal;
	signal.addEventListener(
		"abort",
		() => {
			if (activeSession === signal) {
				activeSession = undefined;
				steamIntegrationStore.session.set(undefined);
			}
		},
		{ once: true },
	);

	steamIntegrationStore.session.set({});
}

/** Publishes one integration's status, only to the Steam session active when created. */
export function createSteamIntegrationReporter(
	id: SteamIntegrationId,
): (status: SteamIntegrationStatus) => void {
	const session = activeSession;

	return (status) => {
		if (session && session === activeSession) {
			steamIntegrationStore.session.set({
				...steamIntegrationStore.session.peek(),
				[id]: status,
			});
		}
	};
}
