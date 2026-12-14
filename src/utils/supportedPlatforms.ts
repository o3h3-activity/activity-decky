import supportedPlatforms from "@shared/supportedPlatforms.json" with {
	type: "json",
};

export type SupportedPlatform = keyof typeof supportedPlatforms;

export const supportedPlatformNames = new Intl.ListFormat("en").format(
	Object.values(supportedPlatforms).map(({ name }) => name),
);
