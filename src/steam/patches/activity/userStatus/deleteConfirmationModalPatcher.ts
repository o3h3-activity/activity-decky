import { afterPatch, findModuleExport } from "@decky/ui";
import { LifetimeScope } from "@steam/lifetimeScope";
import logger from "@utils/logger";
import { isNil } from "es-toolkit";
import type { UserStatusRegistry } from "./statusRegistry";

type DeleteConfirmationModal = Readonly<{
	close: () => void;
	closed?: PromiseLike<unknown>;
}>;

type DeleteConfirmationModalElement = {
	props?: {
		event?: {
			GetUserStatus?: () => {
				time?: bigint | number | string;
			};
		};
	};
};

type DeleteConfirmationModalResult = {
	Close?: unknown;
	ClosedPromise?: unknown;
};

type ModalManagerPrototype = {
	ShowLegacyPopupModal: (...args: unknown[]) => unknown;
	ShowModalInternal: (...args: unknown[]) => unknown;
};

type ModalManagerConstructor = {
	prototype: ModalManagerPrototype;
};

type MaybeModalManagerConstructor = {
	prototype?: Partial<ModalManagerPrototype>;
};

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		!isNil(value) &&
		"then" in value &&
		typeof value.then === "function"
	);
}

function isModalManagerConstructor(
	value: unknown,
): value is ModalManagerConstructor {
	if (typeof value !== "function") {
		return false;
	}

	const candidate = value as MaybeModalManagerConstructor;

	return (
		typeof candidate.prototype?.ShowLegacyPopupModal === "function" &&
		typeof candidate.prototype.ShowModalInternal === "function"
	);
}

function readDeleteConfirmationPostId(element: unknown): string | undefined {
	// Steam's dynamically discovered React component has no exported props type.
	const candidate = element as DeleteConfirmationModalElement | undefined;
	const postTime = candidate?.props?.event?.GetUserStatus?.()?.time;

	if (
		typeof postTime !== "bigint" &&
		typeof postTime !== "number" &&
		typeof postTime !== "string"
	) {
		return undefined;
	}

	return postTime.toString();
}

function isCloseModal(value: unknown): value is () => void {
	return typeof value === "function";
}

function readDeleteConfirmationModal(
	value: unknown,
): DeleteConfirmationModal | undefined {
	// Steam's modal manager result type is internal and unavailable to the plugin.
	const candidate = value as DeleteConfirmationModalResult | undefined;

	if (!isCloseModal(candidate?.Close)) {
		return undefined;
	}

	return {
		close: candidate.Close,
		closed: isPromiseLike(candidate.ClosedPromise)
			? candidate.ClosedPromise
			: undefined,
	};
}

/**
 * Closes Steam's confirmation dialog after Activity deletes a status.
 *
 * Both `ShowModalInternal` and `ShowLegacyPopupModal` return `Close` and
 * `ClosedPromise`. We capture those handles when
 * `props.event.GetUserStatus().time` matches a current-user status in the
 * registry. That time is the post ID Steam uses for deletion; no dialog
 * title or React component name is needed to identify it.
 *
 * `UserStatusPatcher` calls `close` only after deletion succeeds. When a
 * dialog closes normally, its promise removes the saved handle only if it
 * has not been replaced by a newer dialog for the same post. Unmounting
 * drops the handles without closing dialogs the user still has open.
 */
export class UserStatusDeleteConfirmationModalPatcher {
	private readonly deleteModalClosers = new Map<string, () => void>();
	private readonly scope = new LifetimeScope(
		"UserStatus/DeleteModal",
		"statusDeleteConfirmation",
	);

	constructor(private readonly registry: UserStatusRegistry) {
		this.scope.addDisposer(() => {
			this.deleteModalClosers.clear();
		});
	}

	install(): void {
		try {
			this.patchModalManager();
		} catch (error) {
			// The owner's guarded install logs the error itself.
			this.scope.reportInstallation({
				detail: "Steam’s modal manager couldn’t be patched.",
				state: "unavailable",
			});

			throw error;
		}
	}

	private patchModalManager(): void {
		const discoveredConstructor: unknown = findModuleExport(
			isModalManagerConstructor,
		);
		const modalManagerConstructor = isModalManagerConstructor(
			discoveredConstructor,
		)
			? discoveredConstructor
			: undefined;

		if (!modalManagerConstructor) {
			this.scope.reportInstallation({
				detail: "Steam’s modal manager wasn’t found.",
				state: "unavailable",
			});

			return;
		}

		const { prototype } = modalManagerConstructor;

		this.scope.add(
			afterPatch(
				prototype,
				"ShowModalInternal",
				(args: unknown[], result: unknown) => {
					this.captureDeleteConfirmationModal(args[0], result);

					return result;
				},
			),
		);

		this.scope.add(
			afterPatch(
				prototype,
				"ShowLegacyPopupModal",
				(args: unknown[], result: unknown) => {
					this.captureDeleteConfirmationModal(args[1], result);

					return result;
				},
			),
		);

		this.scope.reportInstallation({ state: "installed" });
	}

	close(postId: string): void {
		const closeModal = this.deleteModalClosers.get(postId);

		if (!closeModal) {
			return;
		}

		this.deleteModalClosers.delete(postId);

		try {
			closeModal();
		} catch (error: unknown) {
			logger.error(
				"[UserStatus] Failed to close the delete confirmation modal.",
				{ error, postId },
			);
		}
	}

	/**
	 * Stops tracking callbacks without closing user-visible modals during teardown.
	 */
	unMount(): void {
		this.scope.unMount();
	}

	private captureDeleteConfirmationModal(
		element: unknown,
		result: unknown,
	): void {
		if (this.scope.signal.aborted) {
			return;
		}

		const postId = readDeleteConfirmationPostId(element);

		if (!postId || !this.registry.getOwnedByPostId(postId)) {
			return;
		}

		const modal = readDeleteConfirmationModal(result);

		if (!modal) {
			return;
		}

		const closeModal = modal.close;

		this.deleteModalClosers.set(postId, closeModal);
		const forgetModal = (): void => {
			if (this.deleteModalClosers.get(postId) === closeModal) {
				this.deleteModalClosers.delete(postId);
			}
		};

		if (modal.closed) {
			void Promise.resolve(modal.closed).then(forgetModal).catch(forgetModal);
		}
	}
}
