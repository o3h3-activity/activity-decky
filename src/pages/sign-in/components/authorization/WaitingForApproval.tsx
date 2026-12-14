import { Spinner } from "@decky/ui";
import { formatCountdown } from "@utils/time";
import { type ReactElement, useEffect, useState } from "react";

const REFRESH_INTERVAL_MS = 1000;

type CountdownProps = Readonly<{ codeExpiresAt: number }>;

function Countdown({ codeExpiresAt }: CountdownProps): string {
	const [now, setNow] = useState(Date.now);

	useEffect(() => {
		const interval = setInterval(() => setNow(Date.now()), REFRESH_INTERVAL_MS);

		return () => clearInterval(interval);
	}, []);

	return ` Code expires in ${formatCountdown(codeExpiresAt - now)}.`;
}

/** Spinner plus the time left on the sign-in code; `codeExpiresAt` 0 hides the countdown. */
export function WaitingForApproval({
	codeExpiresAt,
}: CountdownProps): ReactElement {
	return (
		<div className="flex items-center gap-2 text-sm opacity-80">
			<span className="inline-flex size-5 [&>svg]:size-full">
				<Spinner />
			</span>

			<span>
				Waiting for approval…
				{codeExpiresAt > 0 && (
					<Countdown codeExpiresAt={codeExpiresAt} key={codeExpiresAt} />
				)}
			</span>
		</div>
	);
}
