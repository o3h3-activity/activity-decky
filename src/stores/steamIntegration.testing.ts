import { startSteamIntegrationSession } from "./steamIntegration";

/** Starts a Steam integration session for a test; the returned callback ends it. */
export function startTestIntegrationSession(): () => void {
	const session = new AbortController();

	startSteamIntegrationSession(session.signal);

	return () => {
		session.abort();
	};
}
