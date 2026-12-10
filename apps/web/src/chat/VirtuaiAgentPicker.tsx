import { useT } from "@thinkrail/locales/react";
import { useCallback, useEffect, useState } from "react";
import {
	type AgentPickerPhase,
	pickAgentSelection,
	shouldRetryAgentList,
	type VirtuaiAgentChoice,
} from "./virtuaiAgentPickerState";

interface AgentList {
	agents: VirtuaiAgentChoice[];
	selectedId: string;
}

interface DesktopBridge {
	listAgents?: () => Promise<AgentList>;
	selectAgent?: (agentId: string) => Promise<void> | void;
	openAgents?: () => void;
}

/** Sentinel select value — not an agent id. */
const MANAGE_AGENTS = "__virtuai_manage_agents__";
const RELOAD_AGENTS = "__virtuai_reload_agents__";

const RETRY_MS = 2_000;
const MAX_ATTEMPTS = 30;

function desktopBridge(): DesktopBridge | null {
	const value = Reflect.get(globalThis, "__VIRTUAI_DESKTOP__");
	if (typeof value !== "object" || value === null) return null;
	return value as DesktopBridge;
}

/**
 * Completions Dev-chat agent switcher. Retries while login/settle still has an
 * empty list so the control does not disappear forever behind Beta + session id.
 */
export function VirtuaiAgentPicker() {
	const t = useT();
	const bridge = desktopBridge();
	const [agents, setAgents] = useState<VirtuaiAgentChoice[]>([]);
	const [selected, setSelected] = useState("");
	const [phase, setPhase] = useState<AgentPickerPhase>("loading");

	const applyList = useCallback(
		(result: AgentList) => {
			setAgents(result.agents);
			const { displayId, shouldPersist } = pickAgentSelection(result.agents, result.selectedId);
			setSelected(displayId);
			setPhase(result.agents.length > 0 ? "ready" : "empty");
			if (shouldPersist && displayId) void bridge?.selectAgent?.(displayId);
		},
		[bridge],
	);

	const load = useCallback(async (): Promise<AgentPickerPhase> => {
		if (!bridge?.listAgents) return "empty";
		try {
			const result = await bridge.listAgents();
			applyList(result);
			return result.agents.length > 0 ? "ready" : "empty";
		} catch {
			setPhase("error");
			return "error";
		}
	}, [applyList, bridge]);

	useEffect(() => {
		if (!bridge?.listAgents) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let attempt = 0;

		const schedule = (nextPhase: AgentPickerPhase, agentCount: number) => {
			attempt += 1;
			if (!shouldRetryAgentList(nextPhase, agentCount, attempt, MAX_ATTEMPTS)) return;
			timer = setTimeout(() => {
				void run();
			}, RETRY_MS);
		};

		const run = async () => {
			if (cancelled) return;
			if (attempt === 0) setPhase("loading");
			const nextPhase = await load();
			if (cancelled) return;
			schedule(nextPhase, nextPhase === "ready" ? 1 : 0);
		};

		void run();

		const onFocus = () => {
			if (cancelled) return;
			void load();
		};
		window.addEventListener("focus", onFocus);
		return () => {
			cancelled = true;
			if (timer !== undefined) clearTimeout(timer);
			window.removeEventListener("focus", onFocus);
		};
	}, [bridge, load]);

	if (!bridge?.listAgents) return null;

	if (phase === "ready" && agents.length > 0) {
		return (
			<select
				data-testid="virtuai-agent"
				aria-label={t("chat.agent.label")}
				title={t("chat.agent.switchTitle")}
				className="max-w-[220px] truncate bg-transparent text-text-default tr-text-metadata outline-none"
				value={selected}
				onChange={(event) => {
					const agentId = event.target.value;
					if (agentId === MANAGE_AGENTS) {
						event.target.value = selected;
						bridge.openAgents?.();
						return;
					}
					setSelected(agentId);
					void bridge.selectAgent?.(agentId);
				}}
			>
				{agents.map((agent) => (
					<option key={agent.id} value={agent.id}>
						{agent.name}
					</option>
				))}
				{bridge.openAgents ? <option value={MANAGE_AGENTS}>{t("chat.agent.manage")}</option> : null}
			</select>
		);
	}

	const label =
		phase === "loading"
			? t("chat.agent.loading")
			: phase === "error"
				? t("chat.agent.loadFailed")
				: t("chat.agent.empty");

	return (
		<select
			data-testid="virtuai-agent"
			data-phase={phase}
			aria-label={t("chat.agent.label")}
			title={t("chat.agent.switchTitle")}
			className="max-w-[220px] truncate bg-transparent text-text-muted tr-text-metadata outline-none"
			value=""
			onChange={(event) => {
				const value = event.target.value;
				event.target.value = "";
				if (value === MANAGE_AGENTS) {
					bridge.openAgents?.();
					return;
				}
				if (value === RELOAD_AGENTS) void load();
			}}
		>
			<option value="" disabled>
				{label}
			</option>
			{selected ? (
				<option value={selected} disabled>
					{selected}
				</option>
			) : null}
			<option value={RELOAD_AGENTS}>{t("chat.agent.reload")}</option>
			{bridge.openAgents ? <option value={MANAGE_AGENTS}>{t("chat.agent.manage")}</option> : null}
		</select>
	);
}
