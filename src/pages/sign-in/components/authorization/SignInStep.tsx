import type { DeviceAuthorizationStatus } from "@api/account";
import {
	cancelSignIn,
	isSignInInProgress,
	refreshActivityAccount,
	startSignIn,
} from "@stores/account";
import { useActivityAccount } from "@stores/useActivityAccount";
import { isNil } from "es-toolkit";
import {
	type ReactElement,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { SignInContent } from "./SignInContent";

const AUTO_START_STATUSES: Partial<
	Readonly<Record<DeviceAuthorizationStatus, true>>
> = {
	denied: true,
	error: true,
	expired: true,
	signedOut: true,
};

function useAutoStart(): Readonly<{ isReady: boolean; prepare: () => void }> {
	const [isReady, setIsReady] = useState(false);
	const requestIdRef = useRef(0);

	const prepare = useCallback((): void => {
		const request = ++requestIdRef.current;

		void (async () => {
			const current = await refreshActivityAccount();

			if (requestIdRef.current !== request) {
				return;
			}

			if (!isNil(current) && AUTO_START_STATUSES[current.status] === true) {
				startSignIn();
			}

			setIsReady(!isNil(current));
		})();
	}, []);

	useEffect(() => {
		prepare();

		return () => {
			requestIdRef.current += 1;
		};
	}, [prepare]);

	return { isReady, prepare };
}

type SignInStepProps = Readonly<{
	onClose: () => void;
	/** Called once a sign-in started on this page completes. */
	onSignedIn: () => void;
}>;

export function SignInStep({
	onClose,
	onSignedIn,
}: SignInStepProps): ReactElement {
	const { authorization, isBusy, loadError, profile } = useActivityAccount();
	const { isReady, prepare } = useAutoStart();
	const [hasWitnessedSignIn, setHasWitnessedSignIn] = useState(false);
	const status = authorization?.status;

	if (!hasWitnessedSignIn && isSignInInProgress(status)) {
		setHasWitnessedSignIn(true);
	}

	useEffect(() => {
		if (hasWitnessedSignIn && status === "signedIn") {
			onSignedIn();
		}
	}, [hasWitnessedSignIn, onSignedIn, status]);

	const onCancelPage = useCallback((): void => {
		cancelSignIn();
		onClose();
	}, [onClose]);

	return (
		<SignInContent
			authorization={authorization}
			hasWitnessedSignIn={hasWitnessedSignIn}
			isBusy={isBusy}
			isReady={isReady}
			loadError={loadError}
			onCancel={onCancelPage}
			onClose={onClose}
			onRetryLoad={prepare}
			onStart={startSignIn}
			profile={profile}
		/>
	);
}
