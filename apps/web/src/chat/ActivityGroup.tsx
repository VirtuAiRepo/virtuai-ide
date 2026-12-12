import {
	RiBrainLine as Brain,
	RiCheckLine as Check,
	RiArrowRightSLine as ChevronRight,
	RiStackLine as Layers,
	RiLoader4Line as Loader2,
	RiCloseLine as X,
} from "@remixicon/react";
import type { ToolRenderProps, ToolStatus } from "@thinkrail/extension-api/web";
import { type Translator, useT } from "@thinkrail/locales/react";
import { Popover, PopoverContent, PopoverTrigger } from "@thinkrail/ui/popover";
import { cn } from "@thinkrail/ui/utils";
import { type ReactNode, useContext, useLayoutEffect, useRef, useState } from "react";
import { RunningIcon } from "@/components/RunningIcon";
import { firstNonBlankLine } from "@/lib";
import type { ActivityBreadcrumbKind } from "./activityBreadcrumbs";
import { PendingExtUiContext, ToolPromptSlot } from "./ExtUiPrompt";
import { useFold, useFoldGeometry } from "./foldState";
import type { ActivityStep, RoutineToolStep, ThinkingStep } from "./rows";
import { ToolRendererBody } from "./ToolRendererBody";
import { getToolSummary } from "./toolRegistry";

export function ActivityGroup({
	id,
	steps,
	live,
	workspaceRoot,
	onOpenFile,
}: {
	id: string;
	steps: ActivityStep[];
	live: boolean;
	workspaceRoot?: string | undefined;
	onOpenFile?: ((path: string) => void) | undefined;
}) {
	const t = useT();
	const rootRef = useRef<HTMLDivElement | null>(null);
	const prepareChange = useFoldGeometry();
	const completeChange = useRef<() => void>(() => undefined);
	const previousLive = useRef(live);
	// Live → settled collapses in-thread detail into a short summary. Hold the
	// reading anchor so a mid-thread reader does not jump with the height change.
	useLayoutEffect(() => {
		if (previousLive.current === live) return;
		if (previousLive.current && !live) {
			completeChange.current = prepareChange(() => rootRef.current);
		}
		previousLive.current = live;
	}, [live, prepareChange]);
	useLayoutEffect(() => {
		const complete = completeChange.current;
		completeChange.current = () => undefined;
		complete();
	}, [live]);

	const flatSteps = flattenActivitySteps(steps);
	if (live) {
		return (
			<div ref={rootRef}>
				<WorkingActivityBadge
					id={id}
					steps={steps}
					flatSteps={flatSteps}
					workspaceRoot={workspaceRoot}
					onOpenFile={onOpenFile}
				/>
			</div>
		);
	}

	const single = flatSteps.length === 1 ? steps[0] : undefined;
	if (single)
		return (
			<div ref={rootRef}>
				{single.kind === "thinking" ? (
					<ThinkingGroup
						id={single.id}
						thought={single}
						tools={single.tools}
						live={false}
						workspaceRoot={workspaceRoot}
						onOpenFile={onOpenFile}
					/>
				) : (
					<RoutineToolRow step={single} workspaceRoot={workspaceRoot} onOpenFile={onOpenFile} />
				)}
			</div>
		);

	const settledSummary = summarizeSteps(t, steps);
	const breadcrumb = splitSummary(settledSummary);
	return (
		<div ref={rootRef}>
			<GroupDisclosure
				id={id}
				kind="activity"
				testId="activity-group"
				live={false}
				defaultExpanded={false}
				stepCount={flatSteps.length}
				icon={<Layers className="size-12 shrink-0" />}
				breadcrumbLabel={breadcrumb.label}
				breadcrumbMeta={breadcrumb.meta}
				summary={settledSummary}
				awaiting={
					<AwaitingStep
						steps={flatSteps}
						parentId={id}
						workspaceRoot={workspaceRoot}
						onOpenFile={onOpenFile}
					/>
				}
			>
				{steps.map((step) =>
					step.kind === "thinking" ? (
						<ThinkingGroup
							key={step.id}
							id={step.id}
							parentId={id}
							thought={step}
							tools={step.tools}
							live={false}
							workspaceRoot={workspaceRoot}
							onOpenFile={onOpenFile}
						/>
					) : (
						<RoutineToolRow
							key={step.id}
							step={step}
							parentId={id}
							workspaceRoot={workspaceRoot}
							onOpenFile={onOpenFile}
						/>
					),
				)}
			</GroupDisclosure>
		</div>
	);
}

/**
 * Cursor-style live activity: one compact "Working…" badge in the thread.
 * Click opens a popover with the full reasoning/tool stream; the thread height
 * stays badge-sized so collapse at turn end does not yank scroll.
 */
function WorkingActivityBadge({
	id,
	steps,
	flatSteps,
	workspaceRoot,
	onOpenFile,
}: {
	id: string;
	steps: ActivityStep[];
	flatSteps: ActivityStep[];
	workspaceRoot?: string | undefined;
	onOpenFile?: ((path: string) => void) | undefined;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const bodyRef = useRef<HTMLDivElement | null>(null);
	const ticker = liveActivityTicker(t, steps, workspaceRoot);
	const label = t("chat.activity.working");

	useLayoutEffect(() => {
		if (!open) return;
		const body = bodyRef.current;
		if (!body) return;
		body.scrollTop = body.scrollHeight;
	}, [open, steps]);

	return (
		<div
			data-testid="activity-group"
			data-working-badge
			data-chat-fold-root
			data-activity-node-id={id}
			data-activity-node-kind="activity"
			data-activity-node-label={label}
			data-activity-node-meta={ticker}
			data-live="true"
			data-steps={flatSteps.length}
			data-expanded={open}
			className="text-text-muted tr-text-metadata"
		>
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger
					type="button"
					data-testid="working-badge"
					data-activity-node-toggle
					aria-expanded={open}
					aria-haspopup="dialog"
					aria-label={label}
					className={cn(
						"inline-flex max-w-full cursor-pointer select-none items-center gap-6 rounded-full border border-border-default bg-container-elevated-bg px-8 py-4 text-left outline-none",
						"hover:bg-control-bg-hovered focus-visible:ring-2 focus-visible:ring-primary",
						open && "border-control-border-active bg-control-bg-selected",
					)}
				>
					<RunningIcon className="size-14 text-primary" />
					<span className="shrink-0 text-text-default">{label}</span>
					{ticker && ticker !== label ? (
						<span className="min-w-0 truncate" title={ticker}>
							{ticker}
						</span>
					) : null}
				</PopoverTrigger>
				<PopoverContent
					align="start"
					side="bottom"
					data-testid="working-badge-panel"
					role="dialog"
					aria-label={label}
					className="flex w-[min(420px,calc(100vw-24px))] flex-col p-0"
					onOpenAutoFocus={(event) => event.preventDefault()}
				>
					<div className="flex items-center gap-6 border-b border-border-muted px-12 py-8 text-text-default tr-text-ui">
						<Loader2 className="size-14 shrink-0 animate-spin motion-reduce:animate-none" />
						<span>{label}</span>
						<span className="min-w-0 truncate text-text-muted tr-text-metadata">{ticker}</span>
					</div>
					<div
						ref={bodyRef}
						data-testid="working-badge-body"
						className="flex max-h-[min(360px,50vh)] flex-col gap-px overflow-y-auto p-8"
					>
						<ActivityDetail
							id={id}
							steps={steps}
							live
							workspaceRoot={workspaceRoot}
							onOpenFile={onOpenFile}
						/>
					</div>
				</PopoverContent>
			</Popover>
			<AwaitingStep
				steps={flatSteps}
				parentId={id}
				workspaceRoot={workspaceRoot}
				onOpenFile={onOpenFile}
			/>
		</div>
	);
}

function ActivityDetail({
	id,
	steps,
	live,
	workspaceRoot,
	onOpenFile,
}: {
	id: string;
	steps: ActivityStep[];
	live: boolean;
	workspaceRoot?: string | undefined;
	onOpenFile?: ((path: string) => void) | undefined;
}) {
	return (
		<>
			{steps.map((step) =>
				step.kind === "thinking" ? (
					<ThinkingGroup
						key={step.id}
						id={step.id}
						parentId={id}
						thought={step}
						tools={step.tools}
						live={live}
						workspaceRoot={workspaceRoot}
						onOpenFile={onOpenFile}
						forceExpanded={live}
					/>
				) : (
					<RoutineToolRow
						key={step.id}
						step={step}
						parentId={id}
						workspaceRoot={workspaceRoot}
						onOpenFile={onOpenFile}
						forceExpanded={live}
					/>
				),
			)}
		</>
	);
}

export function ThinkingGroup({
	id,
	parentId,
	thought,
	tools,
	live,
	workspaceRoot,
	onOpenFile,
	forceExpanded = false,
}: {
	id: string;
	parentId?: string;
	thought: ThinkingStep;
	tools: RoutineToolStep[];
	live: boolean;
	workspaceRoot?: string | undefined;
	onOpenFile?: ((path: string) => void) | undefined;
	/** Inside the Working popover, show the body without a nested fold. */
	forceExpanded?: boolean;
}) {
	const t = useT();
	const summary =
		live && thought.text.trim()
			? firstNonBlankLine(thought.text) || t("chat.activity.thinkingLive")
			: tools.length > 0
				? live
					? liveActivityTicker(t, tools, workspaceRoot)
					: summarizeSteps(t, tools)
				: t("chat.activity.chars", { chars: formatChars(thought.text.length) });
	if (forceExpanded) {
		return (
			<div
				data-testid="thinking-group"
				data-activity-node-id={id}
				data-activity-parent-id={parentId}
				data-activity-node-kind="thinking"
				data-activity-node-label={t("chat.activity.thinking")}
				data-activity-node-meta={summary}
				data-live={live}
				data-expanded="true"
				data-steps={tools.length}
				className="text-text-muted tr-text-metadata"
			>
				<div className="flex items-center gap-4 px-4 py-2 text-text-default">
					{live ? (
						<Loader2 className="size-12 shrink-0 animate-spin motion-reduce:animate-none" />
					) : (
						<Brain className="size-12 shrink-0" />
					)}
					<span className="shrink-0">{t("chat.activity.thinking")}</span>
				</div>
				<div
					data-testid="thinking-group-text"
					className="whitespace-pre-wrap break-words px-8 py-4 pl-16"
				>
					{thought.text}
				</div>
				{tools.map((step) => (
					<RoutineToolRow
						key={step.id}
						step={step}
						parentId={id}
						workspaceRoot={workspaceRoot}
						onOpenFile={onOpenFile}
						forceExpanded
					/>
				))}
			</div>
		);
	}
	return (
		<GroupDisclosure
			id={id}
			{...(parentId ? { parentId } : {})}
			kind="thinking"
			testId="thinking-group"
			live={live}
			defaultExpanded={false}
			stepCount={tools.length}
			icon={<Brain className="size-12 shrink-0" />}
			label={t("chat.activity.thinking")}
			headline={extractThinkingHeading(thought.text)}
			breadcrumbLabel={t("chat.activity.thinking")}
			breadcrumbMeta={summary}
			summary={summary}
			awaiting={
				<AwaitingStep
					steps={tools}
					parentId={id}
					workspaceRoot={workspaceRoot}
					onOpenFile={onOpenFile}
				/>
			}
		>
			<div
				data-testid="thinking-group-text"
				className="whitespace-pre-wrap break-words px-8 py-4 pl-16"
			>
				{thought.text}
			</div>
			{tools.map((step) => (
				<RoutineToolRow
					key={step.id}
					step={step}
					parentId={id}
					workspaceRoot={workspaceRoot}
					onOpenFile={onOpenFile}
				/>
			))}
		</GroupDisclosure>
	);
}

function GroupDisclosure({
	id,
	parentId,
	kind,
	testId,
	live,
	defaultExpanded = false,
	stepCount,
	icon,
	label,
	headline,
	breadcrumbLabel,
	breadcrumbMeta,
	summary,
	awaiting,
	children,
}: {
	id: string;
	parentId?: string;
	kind: ActivityBreadcrumbKind;
	testId: "activity-group" | "thinking-group";
	live: boolean;
	defaultExpanded?: boolean;
	stepCount: number;
	icon: ReactNode;
	label?: string;
	headline?: string | undefined;
	breadcrumbLabel: string;
	breadcrumbMeta: string;
	summary: string;
	awaiting: ReactNode;
	children: ReactNode;
}) {
	const [expanded, toggle, toggleRef] = useFold(id, defaultExpanded);
	return (
		<div
			data-testid={testId}
			data-chat-fold-root
			data-activity-node-id={id}
			data-activity-parent-id={parentId}
			data-activity-node-kind={kind}
			data-activity-node-label={breadcrumbLabel}
			data-activity-node-meta={breadcrumbMeta}
			data-expanded={expanded}
			data-live={live}
			data-steps={stepCount}
			className="text-text-muted tr-text-metadata"
		>
			<button
				ref={toggleRef}
				type="button"
				data-testid={`${testId}-toggle`}
				data-activity-node-toggle
				aria-expanded={expanded}
				onClick={toggle}
				className="flex w-full cursor-pointer select-none items-center gap-4 rounded-sm px-4 py-2 text-left outline-none hover:bg-control-bg-hovered focus-visible:ring-2 focus-visible:ring-primary"
			>
				<ChevronRight
					className={`size-16 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`}
				/>
				{live ? (
					<Loader2 className="size-12 shrink-0 animate-spin motion-reduce:animate-none" />
				) : (
					icon
				)}
				{label ? (
					<span className={cn("shrink-0 text-text-default", !expanded && headline && "sr-only")}>
						{label}
					</span>
				) : null}
				{!expanded && headline ? (
					<span
						data-testid={`${testId}-headline`}
						className="min-w-0 flex-1 truncate text-text-default"
						title={headline}
					>
						{headline}
					</span>
				) : null}
				<span className="min-w-0 truncate" title={summary}>
					{summary}
				</span>
			</button>
			{expanded ? <div className="flex flex-col gap-px pl-12">{children}</div> : awaiting}
		</div>
	);
}

function AwaitingStep({
	steps,
	parentId,
	workspaceRoot,
	onOpenFile,
}: {
	steps: ActivityStep[];
	parentId: string;
	workspaceRoot?: string | undefined;
	onOpenFile?: ((path: string) => void) | undefined;
}) {
	const toolCallId = useContext(PendingExtUiContext)?.request.toolCallId;
	const step = toolCallId
		? steps.find(
				(candidate): candidate is RoutineToolStep =>
					candidate.kind === "tool" && candidate.toolCallId === toolCallId,
			)
		: undefined;
	if (!step) return null;
	return (
		<div data-testid="activity-awaiting-step" className="flex flex-col gap-px pl-12">
			<RoutineToolRow
				step={step}
				parentId={parentId}
				workspaceRoot={workspaceRoot}
				onOpenFile={onOpenFile}
			/>
		</div>
	);
}

function extractThinkingHeading(text: string): string | undefined {
	const firstLine = firstNonBlankLine(text);
	if (!firstLine) return undefined;
	for (const delimiter of ["**", "__"]) {
		if (!firstLine.startsWith(delimiter) || !firstLine.endsWith(delimiter)) continue;
		const marker = delimiter[0];
		if (firstLine[delimiter.length] === marker || firstLine.at(-delimiter.length - 1) === marker)
			return undefined;
		const heading = firstLine.slice(delimiter.length, -delimiter.length);
		return heading && heading === heading.trim() && !heading.includes(delimiter)
			? heading
			: undefined;
	}
	return undefined;
}

function splitSummary(summary: string): { label: string; meta: string } {
	const separator = summary.indexOf(" · ");
	return separator < 0
		? { label: summary, meta: "" }
		: { label: summary.slice(0, separator), meta: summary.slice(separator + 3) };
}

function flattenActivitySteps(steps: ActivityStep[]): ActivityStep[] {
	return steps.flatMap((step) => (step.kind === "thinking" ? [step, ...step.tools] : [step]));
}

export function summarizeSteps(t: Translator, steps: ActivityStep[]): string {
	const flatSteps = flattenActivitySteps(steps);
	const counts = new Map<string, number>();
	for (const step of flatSteps) {
		const name = step.kind === "thinking" ? t("chat.activity.thinkingStep") : step.toolName;
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const names = [...counts.entries()].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name));
	const MAX_NAMES = 4;
	const shown = names.slice(0, MAX_NAMES).join(", ");
	const more = names.length - MAX_NAMES;
	const count = t("chat.activity.steps", { count: flatSteps.length });
	return `${count} · ${more > 0 ? t("chat.activity.moreNames", { names: shown, count: more }) : shown}`;
}

function liveActivityTicker(
	t: Translator,
	steps: ActivityStep[],
	workspaceRoot: string | undefined,
): string {
	const flatSteps = flattenActivitySteps(steps);
	const current = flatSteps[flatSteps.length - 1];
	if (!current) return t("chat.activity.working");
	if (current.kind === "thinking") return t("chat.activity.thinkingLive");
	const summary = getToolSummary(t, current.toolName, toolRenderProps(current, workspaceRoot));
	return summary ? `${current.toolName} · ${summary}` : `${current.toolName}…`;
}

function toolRenderProps(
	step: RoutineToolStep,
	workspaceRoot: string | undefined,
	onOpenFile?: ((path: string) => void) | undefined,
): ToolRenderProps {
	return {
		toolCallId: step.toolCallId,
		toolName: step.toolName,
		args: step.args,
		result: step.tool?.raw,
		status: step.tool?.status ?? (step.dead ? "error" : "running"),
		workspaceRoot,
		onOpenFile,
		streaming: step.streaming,
	};
}

function RoutineToolRow({
	step,
	parentId,
	workspaceRoot,
	onOpenFile,
	forceExpanded = false,
}: {
	step: RoutineToolStep;
	parentId?: string;
	workspaceRoot?: string | undefined;
	onOpenFile?: ((path: string) => void) | undefined;
	forceExpanded?: boolean;
}) {
	const t = useT();
	const [expanded, toggle, toggleRef] = useFold(step.id);
	const status: ToolStatus = step.tool?.status ?? (step.dead ? "error" : "running");
	const renderProps = toolRenderProps(step, workspaceRoot, onOpenFile);
	const summary = getToolSummary(t, step.toolName, renderProps);
	const showBody = forceExpanded || expanded;
	return (
		<div
			data-testid="activity-step"
			data-chat-fold-root
			data-activity-node-id={step.id}
			data-activity-parent-id={parentId}
			data-activity-node-kind="tool"
			data-activity-node-label={step.toolName}
			data-activity-node-meta={summary}
			data-step="tool"
			data-tool={step.toolName}
			data-status={status}
			data-expanded={showBody}
			className="text-text-muted tr-text-metadata"
		>
			{forceExpanded ? (
				<div className="flex w-full items-center gap-4 px-4 py-2 text-left">
					{status === "running" ? (
						<Loader2 className="size-12 shrink-0 animate-spin motion-reduce:animate-none" />
					) : status === "error" ? (
						<X className="size-12 shrink-0 text-feedback-error" />
					) : (
						<Check className="size-12 shrink-0 text-feedback-success" />
					)}
					<span className="shrink-0 text-text-default">{step.toolName}</span>
					{summary ? (
						<span className="min-w-0 flex-1 truncate" title={summary}>
							{summary}
						</span>
					) : null}
				</div>
			) : (
				<StepHeader
					expanded={expanded}
					onToggle={toggle}
					toggleRef={toggleRef}
					icon={
						status === "running" ? (
							<Loader2 className="size-12 shrink-0 animate-spin motion-reduce:animate-none" />
						) : status === "error" ? (
							<X className="size-12 shrink-0 text-feedback-error" />
						) : (
							<Check className="size-12 shrink-0 text-feedback-success" />
						)
					}
					name={step.toolName}
					summary={summary}
				/>
			)}
			{showBody ? (
				<div className={cn("px-8 pb-4 pl-16", status === "error" && "text-feedback-error")}>
					<ToolRendererBody {...renderProps} imageLabel={summary} />
				</div>
			) : null}
			{forceExpanded ? null : (
				<ToolPromptSlot toolCallId={step.toolCallId} className="my-4 ml-16" />
			)}
		</div>
	);
}

function StepHeader({
	expanded,
	onToggle,
	toggleRef,
	icon,
	name,
	summary,
}: {
	expanded: boolean;
	onToggle: () => void;
	toggleRef: (element: HTMLButtonElement | null) => void;
	icon: ReactNode;
	name: string;
	summary: string;
}) {
	return (
		<button
			ref={toggleRef}
			type="button"
			data-testid="activity-step-toggle"
			data-activity-node-toggle
			aria-expanded={expanded}
			onClick={onToggle}
			className="flex w-full cursor-pointer select-none items-center gap-4 rounded-sm px-4 py-2 text-left outline-none hover:bg-control-bg-hovered focus-visible:ring-2 focus-visible:ring-primary sm:py-2"
		>
			{icon}
			<span className="shrink-0 text-text-default">{name}</span>
			{summary ? (
				<span className="min-w-0 flex-1 truncate" title={summary}>
					{summary}
				</span>
			) : null}
			<ChevronRight
				className={`size-16 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`}
			/>
		</button>
	);
}

function formatChars(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
