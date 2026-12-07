/* oxlint-disable react/forbid-component-props */
/* oxlint-disable jsx-a11y/prefer-tag-over-role -- D-pad focus needs Steam's Focusable, not a native button. */
import { Focusable, PanelSectionRow, Spinner } from "@decky/ui";
import { useValue } from "@legendapp/state/react";
import {
	STEAM_INTEGRATION_GROUPS,
	type SteamIntegrationGroup,
	steamIntegrationStore,
} from "@stores/steamIntegration";
import { type ReactElement, useState } from "react";
import type { IconType } from "react-icons";
import {
	MdCancel,
	MdCheckCircle,
	MdError,
	MdExpandMore,
	MdLinkOff,
	MdRemoveCircle,
	MdWatchLater,
} from "react-icons/md";
import {
	countStates,
	INTEGRATION_STATES,
	type IntegrationEntry,
	type IntegrationState,
	type IntegrationSummary,
	integrationEntries,
	summarizeIntegrations,
	worstState,
} from "./steamIntegrationStatus";

type SummaryStyle = Readonly<{
	/** Gradient start: tints the summary card toward its state. */
	glow: string;
	/** Absent while checking: a spinner stands in. */
	icon?: IconType;
	/** Icon, badge text, and group count color. */
	text: string;
	/** Background behind the state's icon or badge text. */
	tint: string;
}>;

type StateStyle = SummaryStyle &
	Readonly<{
		/** Shown beside the row label; the icon alone says installed or checking. */
		badge?: string;
		/** Health-bar segment. */
		fill: string;
	}>;

/** Steam's own green and blue, so the list reads like the rest of the QAM. */
const STATE_STYLES: Readonly<Record<IntegrationState, StateStyle>> = {
	blocked: {
		badge: "Blocked",
		fill: "bg-slate-500",
		glow: "from-slate-400/15",
		icon: MdRemoveCircle,
		text: "text-slate-400",
		tint: "bg-slate-400/15",
	},
	checking: {
		fill: "bg-white/25 motion-safe:animate-pulse",
		glow: "from-[#1a9fff]/10",
		text: "text-[#1a9fff]",
		tint: "bg-[#1a9fff]/15",
	},
	degraded: {
		badge: "Limited",
		fill: "bg-amber-400",
		glow: "from-amber-400/15",
		icon: MdError,
		text: "text-amber-400",
		tint: "bg-amber-400/15",
	},
	installed: {
		fill: "bg-[#90ba3c]",
		glow: "from-[#90ba3c]/15",
		icon: MdCheckCircle,
		text: "text-[#90ba3c]",
		tint: "bg-[#90ba3c]/15",
	},
	notChecked: {
		badge: "Check on use",
		fill: "bg-[#1a9fff]",
		glow: "from-[#1a9fff]/10",
		icon: MdWatchLater,
		text: "text-[#1a9fff]",
		tint: "bg-[#1a9fff]/15",
	},
	unavailable: {
		badge: "Unavailable",
		fill: "bg-red-400",
		glow: "from-red-400/15",
		icon: MdCancel,
		text: "text-red-400",
		tint: "bg-red-400/15",
	},
};

const NO_SESSION_STYLE: SummaryStyle = {
	glow: "from-white/5",
	icon: MdLinkOff,
	text: "text-slate-400",
	tint: "bg-white/10",
};

/** The section label above the card and each group's title. */
const SUBHEADING_CLASS_NAME =
	"text-[11px] leading-4 font-bold tracking-wider text-slate-400 uppercase";

const GROUP_TITLES: Readonly<Record<SteamIntegrationGroup, string>> = {
	achievements: "Achievements",
	activity: "Activity",
	announcements: "Announcements",
	library: "Library",
};

const NO_SESSION: Omit<IntegrationSummary, "state"> = {
	caption: "Statuses appear once Steam loads Activity",
	headline: "No active Steam session",
};

function renderIcon(
	icon: IconType | undefined,
	className: string,
): ReactElement {
	if (!icon) {
		return (
			<span className={`inline-flex shrink-0 [&>svg]:size-full ${className}`}>
				<Spinner />
			</span>
		);
	}

	const Icon = icon;

	return <Icon aria-hidden="true" className={`shrink-0 ${className}`} />;
}

/** One segment per patch, healthiest first, so trouble collects at the end. */
function renderHealthBar(entries: readonly IntegrationEntry[]): ReactElement {
	return (
		<div aria-hidden="true" className="flex h-1.5 gap-0.5">
			{INTEGRATION_STATES.flatMap((state) =>
				entries
					.filter((entry) => entry.state === state)
					.map(({ id }) => (
						<span
							className={`flex-1 rounded-full ${STATE_STYLES[state].fill}`}
							key={id}
						/>
					)),
			)}
		</div>
	);
}

function renderRow({
	detail,
	id,
	label,
	state,
}: IntegrationEntry): ReactElement {
	const style = STATE_STYLES[state];

	return (
		<Focusable
			className="flex items-start gap-2.5 px-3 py-2 transition-colors"
			// `!` beats Steam's focus styles, so the D-pad position stays visible.
			focusClassName="bg-white/10!"
			focusable
			key={id}
			noFocusRing
		>
			{renderIcon(style.icon, `mt-px size-[18px] ${style.text}`)}

			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="flex items-start justify-between gap-2">
					<span className="text-sm leading-5 text-white">{label}</span>

					{style.badge && (
						<span
							className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] leading-4 font-semibold ${style.tint} ${style.text}`}
						>
							{style.badge}
						</span>
					)}
				</span>

				{detail && (
					<span className="text-xs leading-4 text-slate-400">{detail}</span>
				)}
			</span>
		</Focusable>
	);
}

function renderGroup(
	group: SteamIntegrationGroup,
	entries: readonly IntegrationEntry[],
): ReactElement {
	const { installed } = countStates(entries);

	return (
		<div
			className="flex flex-col overflow-hidden rounded-md bg-white/5 ring-1 ring-white/10 ring-inset"
			key={group}
		>
			<div className="flex items-center justify-between px-3 pt-2.5 pb-1">
				<span className={SUBHEADING_CLASS_NAME}>{GROUP_TITLES[group]}</span>

				<span
					className={`text-xs leading-4 font-semibold tabular-nums ${STATE_STYLES[worstState(entries)].text}`}
				>
					{`${installed}/${entries.length}`}
				</span>
			</div>

			<div className="flex flex-col divide-y divide-white/5">
				{entries.map(renderRow)}
			</div>
		</div>
	);
}

function renderGroups(entries: readonly IntegrationEntry[]): ReactElement {
	return (
		<div className="flex flex-col gap-2">
			{STEAM_INTEGRATION_GROUPS.map((group) =>
				renderGroup(
					group,
					entries.filter((entry) => entry.group === group),
				),
			)}
		</div>
	);
}

/** Health at a glance; with a Steam session, A expands the per-patch list. */
export function SteamIntegrationSettings(): ReactElement {
	const session = useValue(steamIntegrationStore.session);
	const [expanded, setExpanded] = useState(false);
	const entries = session && integrationEntries(session);
	const summary = entries && summarizeIntegrations(entries);
	const { caption, headline } = summary ?? NO_SESSION;
	const style = summary ? STATE_STYLES[summary.state] : NO_SESSION_STYLE;

	return (
		<PanelSectionRow>
			<div className="flex flex-col gap-2 pt-3">
				<span className={SUBHEADING_CLASS_NAME}>Steam integration status</span>

				<Focusable
					aria-expanded={entries ? expanded : undefined}
					className={`flex flex-col gap-3 rounded-md bg-linear-to-br ${style.glow} to-white/5 p-3 ring-1 ring-white/10 ring-inset transition-shadow`}
					focusClassName="ring-2! ring-white/80!"
					focusable={entries !== undefined}
					noFocusRing
					onActivate={() => {
						if (entries) {
							setExpanded((isExpanded) => !isExpanded);
						}
					}}
					onOKActionDescription={expanded ? "Hide patches" : "Show patches"}
					role={entries ? "button" : undefined}
				>
					<div className="flex items-center gap-3">
						<span
							className={`flex size-10 shrink-0 items-center justify-center rounded-full ${style.tint} ${style.text}`}
						>
							{renderIcon(style.icon, "size-6")}
						</span>

						<span className="flex min-w-0 flex-1 flex-col gap-0.5">
							<span className="text-base leading-5 font-semibold text-white">
								{headline}
							</span>

							<span className="text-xs leading-4 text-slate-400 tabular-nums">
								{caption}
							</span>
						</span>
					</div>

					{entries && renderHealthBar(entries)}

					{entries && (
						<MdExpandMore
							aria-hidden="true"
							className={`-my-2 size-6 self-center text-slate-400 transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
						/>
					)}
				</Focusable>

				{expanded && entries && renderGroups(entries)}
			</div>
		</PanelSectionRow>
	);
}
