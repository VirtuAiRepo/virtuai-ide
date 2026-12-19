/**
 * VirtuAI conversations for the IDE history overlay.
 *
 * Lists **web_chat** (Chat) and **opencode** (Completions) for the selected
 * agent, merged by recency. Opening a hit binds Completions continuity and
 * hydrates the Dev transcript — OpenCode never goes through web_chat.
 */

import type { HistoryScope, HistorySearchResult, PromptHit } from "@thinkrail/contracts";
import type { CompletionsFetch } from "./virtuaiTurn";

export interface VirtuaiConversationRow {
	id: number;
	session_id: string;
	agent_id: string;
	title?: string | null;
	updated_at?: string | null;
	last_message_at?: string | null;
	created_at?: string | null;
	message_count?: number;
	pinned?: boolean;
}

/** One row from `GET /api/conversations?channel=opencode`. */
export interface VirtuaiHubConversationRow {
	id: string;
	channel: string;
	row_id: string;
	agent_id?: string | null;
	participant_name?: string | null;
	last_message_at?: string | null;
	created_at?: string | null;
	message_count?: number;
}

export interface VirtuaiMessageRow {
	id: number;
	message_type: string;
	content: string;
	timestamp: string;
}

/** Scopes that mean something when history is served from VirtuAI Completions. */
export const VIRTUAI_HISTORY_SCOPES: Array<HistoryScope["kind"]> = ["chat", "workspace"];

/** PromptHit.sessionId prefix for Completions / OpenCode channel rows. */
export const OPENCODE_HISTORY_PREFIX = "opencode:";

function liveEnv(): Record<string, string | undefined> {
	const proc = Reflect.get(globalThis, "process") as
		| { env?: Record<string, string | undefined> }
		| undefined;
	return proc?.env ?? {};
}

export function virtuaiHistoryAccount(
	env: Record<string, string | undefined> = liveEnv(),
): { server: string; token: string; workspaceId: string; agentId: string } | null {
	const server = env.VIRTUAI_SERVER?.trim().replace(/\/$/, "") ?? "";
	const token = env.VIRTUAI_TOKEN?.trim() ?? "";
	const workspaceId = env.VIRTUAI_WORKSPACE_ID?.trim() ?? "";
	const agentId = env.VIRTUAI_AGENT_ID?.trim() ?? "";
	if (!server || !token || !workspaceId || !agentId) return null;
	return { server, token, workspaceId, agentId };
}

/** Console session present but no agent selected yet — history cannot list. */
export function virtuaiHistoryNeedsAgent(
	env: Record<string, string | undefined> = liveEnv(),
): boolean {
	const server = env.VIRTUAI_SERVER?.trim() ?? "";
	const token = env.VIRTUAI_TOKEN?.trim() ?? "";
	const workspaceId = env.VIRTUAI_WORKSPACE_ID?.trim() ?? "";
	const agentId = env.VIRTUAI_AGENT_ID?.trim() ?? "";
	return Boolean(server && token && workspaceId && !agentId);
}

function headers(account: { token: string; workspaceId: string }): HeadersInit {
	return {
		Authorization: `Bearer ${account.token}`,
		"Workspace-ID": account.workspaceId,
		Accept: "application/json",
	};
}

function stampIso(raw: string | null | undefined): number {
	const ms = raw ? Date.parse(raw) : Number.NaN;
	return Number.isFinite(ms) ? ms : 0;
}

function stamp(row: VirtuaiConversationRow): number {
	return stampIso(row.last_message_at || row.updated_at || row.created_at);
}

/** True when History encoded an OpenCode / Completions conversation. */
export function isOpencodeHistorySession(sessionId: string): boolean {
	return sessionId.startsWith(OPENCODE_HISTORY_PREFIX);
}

/**
 * Completions `X-Session-Id` header value for a history hit.
 * Server `thread_id_for` appends `::{agent_id}`, so we store only the OpenCode
 * session ULID (not `session::agent`).
 */
export function completionsBindId(sessionId: string, agentId: string): string {
	if (!isOpencodeHistorySession(sessionId)) return sessionId;
	const ref = sessionId.slice(OPENCODE_HISTORY_PREFIX.length);
	const suffix = `::${agentId}`;
	if (ref.endsWith(suffix)) return ref.slice(0, -suffix.length);
	const cut = ref.indexOf("::");
	return cut >= 0 ? ref.slice(0, cut) : ref;
}

/** Hub / event-store row_id: `session::agent`. */
export function opencodeRowId(sessionId: string, agentId: string): string {
	const header = completionsBindId(sessionId, agentId);
	return `${header}::${agentId}`;
}

/** Encode an OpenCode session header for PromptHit.sessionId. */
export function opencodeHistorySessionId(sessionHeader: string): string {
	const header = sessionHeader.trim();
	if (!header) return OPENCODE_HISTORY_PREFIX;
	if (header.startsWith(OPENCODE_HISTORY_PREFIX)) return header;
	return `${OPENCODE_HISTORY_PREFIX}${header}`;
}

export function conversationToPromptHit(
	row: VirtuaiConversationRow,
	ideWorkspaceId: string,
	projectId: string | undefined,
): PromptHit {
	const title = (row.title || "").trim();
	return {
		text: title || "Conversation",
		timestamp: stamp(row),
		sessionId: row.session_id,
		...(title ? { sessionTitle: title } : {}),
		workspaceId: ideWorkspaceId,
		...(projectId ? { projectId } : {}),
		cwd: "virtuai",
		messageIndex: 0,
		anchorText: title || row.session_id,
	};
}

export function opencodeHubToPromptHit(
	row: VirtuaiHubConversationRow,
	agentId: string,
	ideWorkspaceId: string,
	projectId: string | undefined,
): PromptHit | null {
	if ((row.channel || "").toLowerCase() !== "opencode") return null;
	const rowId = (row.row_id || "").trim();
	if (!rowId) return null;
	const bind = completionsBindId(
		rowId.startsWith(OPENCODE_HISTORY_PREFIX) ? rowId : opencodeHistorySessionId(rowId),
		agentId,
	);
	if (!bind) return null;
	const title = (row.participant_name || "").trim();
	const short = title.length > 120 ? `${title.slice(0, 117)}…` : title;
	const sessionId = opencodeHistorySessionId(bind);
	return {
		text: short || "Completions chat",
		timestamp: stampIso(row.last_message_at || row.created_at),
		sessionId,
		...(short ? { sessionTitle: short } : {}),
		workspaceId: ideWorkspaceId,
		...(projectId ? { projectId } : {}),
		cwd: "virtuai",
		messageIndex: 0,
		anchorText: short || sessionId,
	};
}

/** Merge web_chat + OpenCode hits; newest first; de-dupe by sessionId. */
export function mergeHistoryPromptHits(hits: PromptHit[], limit: number): PromptHit[] {
	const seen = new Set<string>();
	const out: PromptHit[] = [];
	const sorted = [...hits].sort(
		(a, b) => b.timestamp - a.timestamp || a.sessionId.localeCompare(b.sessionId),
	);
	for (const hit of sorted) {
		if (seen.has(hit.sessionId)) continue;
		seen.add(hit.sessionId);
		out.push(hit);
		if (out.length >= limit) break;
	}
	return out;
}

function emptyVirtuaiResult(
	emptyReason: NonNullable<HistorySearchResult["emptyReason"]>,
): HistorySearchResult {
	return {
		prompts: [],
		messages: [],
		promptTotal: 0,
		messageTotal: 0,
		indexing: false,
		availableScopes: VIRTUAI_HISTORY_SCOPES,
		emptyReason,
	};
}

async function fetchWebChatRows(
	account: { server: string; token: string; workspaceId: string; agentId: string },
	query: string,
	limit: number,
	fetchImpl: CompletionsFetch,
): Promise<VirtuaiConversationRow[]> {
	const params = new URLSearchParams({ limit: String(limit), offset: "0" });
	if (query) params.set("q", query.slice(0, 120));
	const response = await fetchImpl(
		`${account.server}/api/web-chat/conversations/${encodeURIComponent(account.agentId)}?${params}`,
		{ headers: headers(account) },
	);
	if (!response.ok) throw new Error(`VirtuAI history HTTP ${response.status}`);
	return (await response.json()) as VirtuaiConversationRow[];
}

async function fetchOpencodeHubRows(
	account: { server: string; token: string; workspaceId: string; agentId: string },
	query: string,
	limit: number,
	fetchImpl: CompletionsFetch,
): Promise<VirtuaiHubConversationRow[]> {
	const params = new URLSearchParams({
		page: "1",
		limit: String(Math.min(100, Math.max(1, limit))),
		channel: "opencode",
		agent_id: account.agentId,
		active_only: "false",
	});
	if (query) params.set("q", query.slice(0, 120));
	const response = await fetchImpl(`${account.server}/api/conversations/?${params}`, {
		headers: headers(account),
	});
	// Missing conversations.view (403) or older servers: keep web_chat-only history.
	if (response.status === 403 || response.status === 404) return [];
	if (!response.ok) throw new Error(`VirtuAI OpenCode history HTTP ${response.status}`);
	const body = (await response.json()) as { conversations?: VirtuaiHubConversationRow[] };
	return body.conversations ?? [];
}

export async function searchVirtuaiConversations(
	query: string,
	ideWorkspaceId: string,
	projectId: string | undefined,
	limit = 50,
	env: Record<string, string | undefined> = liveEnv(),
	fetchImpl: CompletionsFetch = fetch,
	scope: HistoryScope | undefined = undefined,
): Promise<HistorySearchResult> {
	if (virtuaiHistoryNeedsAgent(env)) {
		return emptyVirtuaiResult("no-agent");
	}
	const account = virtuaiHistoryAccount(env);
	if (!account) {
		return { prompts: [], messages: [], promptTotal: 0, messageTotal: 0, indexing: false };
	}
	const q = query.trim();
	const fetchLimit = Math.min(100, Math.max(limit, 50));

	const [webRows, opencodeRows] = await Promise.all([
		fetchWebChatRows(account, q, fetchLimit, fetchImpl),
		fetchOpencodeHubRows(account, q, fetchLimit, fetchImpl),
	]);

	let webHits = webRows.map((row) => conversationToPromptHit(row, ideWorkspaceId, projectId));
	let openHits = opencodeRows
		.map((row) => opencodeHubToPromptHit(row, account.agentId, ideWorkspaceId, projectId))
		.filter((hit): hit is PromptHit => hit !== null);

	// VirtuAI Completions is one agent at a time. "This chat" narrows to the
	// Completions conversation bound to this IDE tab.
	if (scope?.kind === "chat") {
		const bound = virtuaiConversationFor(scope.sessionId);
		if (!bound) {
			webHits = [];
			openHits = [];
		} else {
			const openKey = opencodeHistorySessionId(bound);
			webHits = webHits.filter((hit) => hit.sessionId === bound);
			openHits = openHits.filter(
				(hit) =>
					hit.sessionId === openKey || completionsBindId(hit.sessionId, account.agentId) === bound,
			);
		}
	}

	const prompts = mergeHistoryPromptHits([...webHits, ...openHits], limit);
	const emptyReason =
		prompts.length > 0 ? undefined : q ? ("no-matches" as const) : ("no-conversations" as const);
	return {
		prompts,
		messages: [],
		promptTotal: prompts.length,
		messageTotal: 0,
		indexing: false,
		availableScopes: VIRTUAI_HISTORY_SCOPES,
		...(emptyReason ? { emptyReason } : {}),
	};
}

function hubMessagesToRows(
	messages: Array<{ id?: number | string; role?: string; content?: string; timestamp?: string }>,
): VirtuaiMessageRow[] {
	const out: VirtuaiMessageRow[] = [];
	for (const msg of messages) {
		const role = (msg.role || "").toLowerCase();
		const message_type =
			role === "user" || role === "human"
				? "user"
				: role === "assistant" || role === "bot" || role === "ai"
					? "assistant"
					: "";
		if (!message_type) continue;
		const content = typeof msg.content === "string" ? msg.content : "";
		out.push({
			id: typeof msg.id === "number" ? msg.id : out.length + 1,
			message_type,
			content,
			timestamp: msg.timestamp || new Date(0).toISOString(),
		});
	}
	return out;
}

export async function fetchVirtuaiConversationMessages(
	sessionId: string,
	env: Record<string, string | undefined> = liveEnv(),
	fetchImpl: CompletionsFetch = fetch,
): Promise<VirtuaiMessageRow[]> {
	const account = virtuaiHistoryAccount(env);
	if (!account) throw new Error("VirtuAI session missing");

	if (isOpencodeHistorySession(sessionId)) {
		const rowId = opencodeRowId(sessionId, account.agentId);
		const params = new URLSearchParams({ page: "1", limit: "200" });
		const response = await fetchImpl(
			`${account.server}/api/conversations/opencode/${encodeURIComponent(rowId)}?${params}`,
			{ headers: headers(account) },
		);
		if (!response.ok) throw new Error(`VirtuAI OpenCode conversation HTTP ${response.status}`);
		const body = (await response.json()) as {
			messages?: Array<{
				id?: number | string;
				role?: string;
				content?: string;
				timestamp?: string;
			}>;
		};
		return hubMessagesToRows(body.messages ?? []);
	}

	const response = await fetchImpl(
		`${account.server}/api/web-chat/conversations/${encodeURIComponent(account.agentId)}/${encodeURIComponent(sessionId)}?message_limit=200&message_offset=0`,
		{ headers: headers(account) },
	);
	if (!response.ok) throw new Error(`VirtuAI conversation HTTP ${response.status}`);
	const body = (await response.json()) as { messages?: VirtuaiMessageRow[] };
	return body.messages ?? [];
}

/**
 * Bind Completions continuity for a history open.
 * OpenCode hits bind the session ULID only (server appends ::agent).
 */
export function bindFromHistorySession(
	ideSessionId: string,
	historySessionId: string,
	agentId: string,
): string {
	const bindId = completionsBindId(historySessionId, agentId);
	bindVirtuaiConversation(ideSessionId, bindId);
	return bindId;
}

export async function deleteVirtuaiConversation(
	sessionId: string,
	env: Record<string, string | undefined> = liveEnv(),
	fetchImpl: CompletionsFetch = fetch,
): Promise<void> {
	const account = virtuaiHistoryAccount(env);
	if (!account) throw new Error("VirtuAI session missing");
	if (isOpencodeHistorySession(sessionId)) {
		// Event-store OpenCode threads have no delete API in the hub; treat as no-op.
		return;
	}
	const response = await fetchImpl(
		`${account.server}/api/web-chat/conversations/${encodeURIComponent(account.agentId)}/${encodeURIComponent(sessionId)}`,
		{ method: "DELETE", headers: headers(account) },
	);
	if (!response.ok && response.status !== 404) {
		throw new Error(`VirtuAI delete HTTP ${response.status}`);
	}
}

export type VirtuaiTranscriptMessage =
	| {
			role: "user";
			content: Array<{ type: "text"; text: string }>;
			timestamp: number;
	  }
	| {
			role: "assistant";
			content: Array<{ type: "text"; text: string }>;
			timestamp: number;
			stopReason: "stop";
	  };

export function messagesToTranscript(rows: VirtuaiMessageRow[]): VirtuaiTranscriptMessage[] {
	const out: VirtuaiTranscriptMessage[] = [];
	for (const row of rows) {
		const text = typeof row.content === "string" ? row.content : "";
		const timestamp = Date.parse(row.timestamp);
		const ts = Number.isFinite(timestamp) ? timestamp : Date.now();
		if (row.message_type === "user") {
			out.push({ role: "user", content: [{ type: "text", text }], timestamp: ts });
		} else if (row.message_type === "assistant" || row.message_type === "bot") {
			out.push({
				role: "assistant",
				content: [{ type: "text", text }],
				timestamp: ts,
				stopReason: "stop",
			});
		}
	}
	return out;
}

/** IDE chat session id → VirtuAI Completions X-Session-Id (web_chat id or OpenCode ULID). */
const conversationBindings = new Map<string, string>();

export function bindVirtuaiConversation(ideSessionId: string, virtuaiSessionId: string): void {
	conversationBindings.set(ideSessionId, virtuaiSessionId);
}

export function virtuaiConversationFor(ideSessionId: string): string | undefined {
	return conversationBindings.get(ideSessionId);
}

/**
 * Drop Completions conversation bindings (all IDE tabs).
 *
 * Beta agent-switch rule: keep the IDE chat + Plan file (`planSessionId`), but
 * clear bindings so the next turn opens a **new** VirtuAI conversation under
 * the newly selected agent. History for the previous agent stays under that
 * agent in the history overlay.
 */
export function clearVirtuaiConversationBindings(): void {
	conversationBindings.clear();
}
