import { observable } from "@legendapp/state";

/** Whether the bundled game-anatomy extension can identify ROMs. */
export type GameDetectionStatus = "available" | "checking" | "unavailable";

export const gameDetectionStore = observable<{ status: GameDetectionStatus }>({
	status: "checking",
});
