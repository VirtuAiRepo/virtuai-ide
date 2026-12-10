export interface VirtuaiAgentChoice {
	id: string;
	name: string;
}

export type AgentPickerPhase = "loading" | "ready" | "empty" | "error";

/**
 * Decide which agent the Dev chat select should show, and whether the host
 * sticky id must be rewritten (Completions-ineligible / missing sticky).
 */
export function pickAgentSelection(
	agents: readonly VirtuaiAgentChoice[],
	selectedId: string,
): { displayId: string; shouldPersist: boolean } {
	const sticky = selectedId.trim();
	if (agents.length === 0) {
		return { displayId: sticky, shouldPersist: false };
	}
	if (sticky && agents.some((agent) => agent.id === sticky)) {
		return { displayId: sticky, shouldPersist: false };
	}
	const first = agents[0]?.id ?? "";
	return { displayId: first, shouldPersist: Boolean(first) };
}

/** Keep polling while the bridge is up but the agent list is still empty. */
export function shouldRetryAgentList(
	phase: AgentPickerPhase,
	agentCount: number,
	attempt: number,
	maxAttempts: number,
): boolean {
	if (attempt >= maxAttempts) return false;
	if (phase === "ready" && agentCount > 0) return false;
	return phase === "loading" || phase === "empty" || phase === "error" || agentCount === 0;
}
