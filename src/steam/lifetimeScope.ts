import type { Patch } from "@decky/ui";
import {
	createSteamIntegrationReporter,
	STEAM_PATCH_INSTALL_FAILED,
	type SteamIntegrationId,
	type SteamIntegrationStatus,
} from "@stores/steamIntegration";
import logger from "@utils/logger";

type Disposer = () => void;

/** Reports a status; unavailable and degraded ones are also logged, with `cause` if given. */
export type IntegrationReporter = (
	status: SteamIntegrationStatus,
	cause?: unknown,
) => void;

/**
 * One owner's lifetime: an abort signal plus LIFO cleanup.
 * `signal` aborts as soon as `unMount()` starts, before any disposer runs.
 */
export class LifetimeScope {
	private readonly disposers: Disposer[] = [];
	private readonly lifetime = new AbortController();
	/** Reports the integration this owner installs; without one, problems are only logged. */
	readonly reportInstallation: IntegrationReporter;

	constructor(
		private readonly owner: string,
		integration?: SteamIntegrationId,
	) {
		this.reportInstallation = this.reporter(integration);
	}

	get signal(): AbortSignal {
		return this.lifetime.signal;
	}

	/** Reports until this lifetime ends; a status equal to the last one is dropped. */
	reporter(integration?: SteamIntegrationId): IntegrationReporter {
		const publish = integration && createSteamIntegrationReporter(integration);
		let last: SteamIntegrationStatus | undefined;

		return (status, cause) => {
			if (
				this.signal.aborted ||
				(last?.state === status.state && last.detail === status.detail)
			) {
				return;
			}

			last = status;

			if (status.state === "unavailable" || status.state === "degraded") {
				const message = `[${this.owner}] ${status.detail}`;

				if (cause === undefined) {
					logger.error(message);
				} else {
					logger.error(message, cause);
				}
			}

			publish?.(status);
		};
	}

	/** Starts installation; a live failure is reported and unmounts, an ended lifetime stays silent. */
	installGuarded(install: () => Promise<void>): void {
		void install().catch((error: unknown) => {
			if (this.signal.aborted) {
				return;
			}

			this.reportInstallation(STEAM_PATCH_INSTALL_FAILED, error);
			this.unMount();
		});
	}

	/** Registers a @decky/ui patch handle; unpatched at once if already unmounted. */
	add(patch: Patch): void {
		this.addDisposer(() => {
			patch.unpatch();
		});
	}

	/** Adopts a resource, unmounting it together with this scope. */
	track<T extends { unMount(): void }>(resource: T): T {
		this.addDisposer(() => {
			resource.unMount();
		});

		return resource;
	}

	/** Registers a raw cleanup callback; run at once if already unmounted. */
	addDisposer(dispose: Disposer): void {
		if (this.signal.aborted) {
			this.run(dispose);

			return;
		}

		this.disposers.push(dispose);
	}

	unMount(): void {
		if (this.signal.aborted) {
			return;
		}

		this.lifetime.abort();

		for (let index = this.disposers.length - 1; index >= 0; index -= 1) {
			this.run(this.disposers[index]);
		}

		this.disposers.length = 0;
	}

	private run(dispose: Disposer): void {
		try {
			dispose();
		} catch (error: unknown) {
			logger.error(`[${this.owner}] Failed to run disposer`, error);
		}
	}
}
