import {
	STEAM_INTEGRATIONS,
	type SteamIntegration,
	type SteamIntegrationGroup,
	type SteamIntegrationId,
	type SteamIntegrationSession,
	type SteamIntegrationStatus,
} from "@stores/steamIntegration";

/** `checking` until the patch reports to the current Steam session. */
export type IntegrationState = "checking" | SteamIntegrationStatus["state"];

/** Least to most severe: orders the health bar and picks the worst state. */
export const INTEGRATION_STATES = [
	"installed",
	"notChecked",
	"checking",
	"blocked",
	"degraded",
	"unavailable",
] as const satisfies readonly IntegrationState[];

export type IntegrationEntry = Readonly<{
	detail?: string;
	group: SteamIntegrationGroup;
	id: SteamIntegrationId;
	label: string;
	state: IntegrationState;
}>;

export type IntegrationSummary = Readonly<{
	caption: string;
	headline: string;
	/** Styles the summary like an entry in this state. */
	state: IntegrationState;
}>;

const INTEGRATIONS_BY_ID = new Map(
	STEAM_INTEGRATIONS.map((integration) => [integration.id, integration]),
);

/** Unreported integrations are blocked once the one they require reports anything but installed. */
function statusOf(
	integration: SteamIntegration,
	session: SteamIntegrationSession,
): SteamIntegrationStatus | undefined {
	const status = session[integration.id];
	const required =
		integration.requires && INTEGRATIONS_BY_ID.get(integration.requires);

	if (status || !required) {
		return status;
	}

	const requiredStatus = statusOf(required, session);

	return requiredStatus && requiredStatus.state !== "installed"
		? { detail: `Requires ${required.label}.`, state: "blocked" }
		: undefined;
}

export function integrationEntries(
	session: SteamIntegrationSession,
): IntegrationEntry[] {
	return STEAM_INTEGRATIONS.map((integration) => {
		const status = statusOf(integration, session);

		return {
			detail: status?.detail,
			group: integration.group,
			id: integration.id,
			label: integration.label,
			state: status?.state ?? "checking",
		};
	});
}

export function worstState(
	entries: readonly IntegrationEntry[],
): IntegrationState {
	return (
		INTEGRATION_STATES.findLast((state) =>
			entries.some((entry) => entry.state === state),
		) ?? "installed"
	);
}

export function countStates(
	entries: readonly IntegrationEntry[],
): Record<IntegrationState, number> {
	const counts: Record<IntegrationState, number> = {
		blocked: 0,
		checking: 0,
		degraded: 0,
		installed: 0,
		notChecked: 0,
		unavailable: 0,
	};

	for (const { state } of entries) {
		counts[state] += 1;
	}

	return counts;
}

/** One headline for the whole session, chosen by its worst state. */
export function summarizeIntegrations(
	entries: readonly IntegrationEntry[],
): IntegrationSummary {
	const counts = countStates(entries);
	const installed = `${counts.installed} of ${entries.length} installed`;
	const state = worstState(entries);

	if (state === "installed") {
		return { caption: installed, headline: "All patches installed", state };
	}

	if (state === "notChecked") {
		return {
			caption: "Some checks run when used",
			headline: "No setup errors",
			state: "installed",
		};
	}

	if (state === "checking") {
		return {
			caption: `${entries.length - counts.checking} of ${entries.length} checked`,
			headline: "Checking Steam integration…",
			state,
		};
	}

	// Blocked entries come with the failure that blocks them; only that counts.
	const issues = counts.unavailable + counts.degraded;

	return {
		caption: installed,
		headline:
			issues === 1
				? "1 patch needs attention"
				: `${issues} patches need attention`,
		state,
	};
}
