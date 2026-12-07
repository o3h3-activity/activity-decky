import { expect, it } from "vitest";
import {
	createSteamIntegrationReporter,
	startSteamIntegrationSession,
	steamIntegrationStore,
} from "./steamIntegration";

it("discards old patch results and clears the active Steam session on logout", () => {
	const previous = new AbortController();
	const current = new AbortController();

	try {
		startSteamIntegrationSession(previous.signal);
		const reportOldFeed = createSteamIntegrationReporter("activityFeed");

		reportOldFeed({ detail: "Service missing.", state: "unavailable" });
		expect(steamIntegrationStore.session.get()?.activityFeed?.state).toBe(
			"unavailable",
		);

		startSteamIntegrationSession(current.signal);
		const reportNewFeed = createSteamIntegrationReporter("activityFeed");

		expect(steamIntegrationStore.session.get()?.activityFeed).toBeUndefined();
		reportNewFeed({ state: "installed" });
		previous.abort();
		reportOldFeed({ detail: "Late failure.", state: "unavailable" });
		expect(steamIntegrationStore.session.get()?.activityFeed?.state).toBe(
			"installed",
		);

		current.abort();
		reportNewFeed({ state: "installed" });
		expect(steamIntegrationStore.session.get()).toBeUndefined();
	} finally {
		current.abort();
		previous.abort();
	}
});
