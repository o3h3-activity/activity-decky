import { findSP } from "@decky/ui";
import type { LifetimeScope } from "@steam/lifetimeScope";
import logger from "@utils/logger";
import { isNil } from "es-toolkit";
import stylesheet from "./tailwind.css?inline";

const STYLE_ELEMENT_ID = "activity-tailwind";

/** The plugin load whose unmount removes every injected copy. */
let owner: LifetimeScope | undefined;
/** Copies from the current plugin load, as opposed to leftovers from a previous one. */
const injected = new WeakSet<Element>();

function inject(document: Document, scope: LifetimeScope): void {
	const existing = document.querySelector(`#${STYLE_ELEMENT_ID}`);

	if (existing && injected.has(existing)) {
		return;
	}

	existing?.remove();

	const style = document.createElement("style");

	style.id = STYLE_ELEMENT_ID;
	style.textContent = stylesheet;
	document.head.append(style);
	injected.add(style);

	scope.addDisposer(() => {
		style.remove();
	});
}

/**
 * Injects the compiled Tailwind stylesheet into the Steam UI window's <head>, replacing a copy
 * left by a previous plugin load; every copy, including those `attachTailwind` adds, is removed
 * when `scope` unmounts.
 */
export function injectTailwind(scope: LifetimeScope): void {
	owner = scope;
	scope.addDisposer(() => {
		if (owner === scope) {
			owner = undefined;
		}
	});

	// Typed `Window`, but yields `undefined` when the gamepad UI root is missing.
	const spWindow: Nullable<Window> = findSP();

	if (isNil(spWindow)) {
		logger.error(
			"[activity] Steam UI window not found; Tailwind styles not injected",
		);

		return;
	}

	inject(spWindow.document, scope);
}

/**
 * Ref callback for UI rendered outside the Steam UI window: the Quick Access Menu is a separate
 * document, so it needs its own copy of the stylesheet.
 */
export function attachTailwind(element: HTMLElement | null): void {
	if (element && owner && !owner.signal.aborted) {
		inject(element.ownerDocument, owner);
	}
}
