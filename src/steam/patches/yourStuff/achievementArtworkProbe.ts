import type { IntegrationReporter } from "@steam/lifetimeScope";
import type { SteamIntegrationStatus } from "@stores/steamIntegration";
import type { PlatformAchievement } from "@typings/achievements";

type SchemaAchievement = Readonly<{
	api_name: string;
	icon_achieved: string;
	icon_unachieved: string;
}>;

type AchievementSchema = Readonly<{
	groups: readonly Readonly<{ achievements: readonly SchemaAchievement[] }>[];
}>;

type ProviderAchievements = ReadonlyMap<string, PlatformAchievement>;

type UrlStoreWithAchievementIcons = typeof window.urlStore & {
	BuildCachedAchievementIconURL?: (appId: number, badge: string) => unknown;
};

/** Provider badges are absolute URLs; Steam's own badges are CDN file names. */
function isRemoteBadge(url: string | undefined): url is string {
	return url?.startsWith("https://") === true;
}

/**
 * Pairs each schema achievement the provider knows with its provider data.
 * @yields The schema entry and the provider achievement with its `api_name`.
 */
function* providerMatches(
	schema: AchievementSchema,
	providerAchievements: ProviderAchievements,
): Generator<readonly [SchemaAchievement, PlatformAchievement]> {
	for (const group of schema.groups) {
		for (const achievement of group.achievements) {
			const source = providerAchievements.get(achievement.api_name);

			if (source) {
				yield [achievement, source];
			}
		}
	}
}

/** The provider badge a v2 schema entry already carries, unlocked first. */
function carriedBadge(
	achievement: SchemaAchievement,
	source: PlatformAchievement,
): string | undefined {
	const unlockedIcon = source.unlocked_icon ?? source.icon;

	if (
		achievement.icon_achieved === unlockedIcon &&
		isRemoteBadge(unlockedIcon)
	) {
		return unlockedIcon;
	}

	return achievement.icon_unachieved === source.icon &&
		isRemoteBadge(source.icon)
		? source.icon
		: undefined;
}

/** Gamepad mode builds the image URL from the v2 schema badge. */
function checkBadgeUrl(appId: number, badge: string): SteamIntegrationStatus {
	const urlStore = window.urlStore as undefined | UrlStoreWithAchievementIcons;
	let url: unknown;

	try {
		url = urlStore?.BuildCachedAchievementIconURL?.(appId, badge);
	} catch {
		// An inconclusive diagnostic must not disrupt Steam’s cache update.
	}

	if (url === badge) {
		return { state: "installed" };
	}

	return typeof url === "string" && url.endsWith(`/${badge}`)
		? {
				detail: "Steam adds its own path to badge image URLs in this view.",
				state: "unavailable",
			}
		: {
				detail:
					"Steam’s badge image URLs couldn’t be verified, so badges may not show.",
				state: "degraded",
			};
}

/**
 * Reports whether Steam shows provider badge images.
 *
 * The patcher rewrites legacy schemas, so a provider badge there is enough.
 * Steam's newer `schema_v2` cache is left alone; there we check the badge URL
 * gamepad mode would build. Until one schema carried a provider badge, the
 * status says what still needs opening.
 */
export class AchievementArtworkProbe {
	private hasObservedArtwork = false;

	constructor(private readonly report: IntegrationReporter) {}

	/** Steam's query cache delivers the schemas this probe checks. */
	queryCacheChecked(found: boolean): void {
		this.report(
			found
				? {
						detail:
							"Open the achievements of a supported shortcut to check badge images.",
						state: "notChecked",
					}
				: {
						detail:
							"Steam’s achievement query cache wasn’t found, so badge images can’t be checked.",
						state: "degraded",
					},
		);
	}

	observeLegacySchema(
		schema: AchievementSchema,
		providerAchievements: ProviderAchievements,
	): void {
		for (const [, source] of providerMatches(schema, providerAchievements)) {
			if (isRemoteBadge(source.unlocked_icon) || isRemoteBadge(source.icon)) {
				this.hasObservedArtwork = true;
				this.report({ state: "installed" });

				return;
			}
		}

		this.reportNoArtwork();
	}

	observeV2Schema(
		appId: number,
		schema: AchievementSchema,
		providerAchievements: ProviderAchievements,
	): void {
		for (const [achievement, source] of providerMatches(
			schema,
			providerAchievements,
		)) {
			const badge = carriedBadge(achievement, source);

			if (badge) {
				this.hasObservedArtwork = true;
				this.report(checkBadgeUrl(appId, badge));

				return;
			}
		}

		this.reportNoArtwork();
	}

	private reportNoArtwork(): void {
		if (!this.hasObservedArtwork) {
			this.report({
				detail: "The opened shortcut had no provider badge images to check.",
				state: "notChecked",
			});
		}
	}
}
