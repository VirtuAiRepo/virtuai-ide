import type { ChatFileContent, ImageContent, PiEvent } from "@thinkrail/contracts";
import {
	buildCompletionsUserContent,
	completionsFailureText,
	rewriteCompletionsUserMediaToRefs,
	validateCompletionsTurnMedia,
} from "./completionsMedia";
import { applyHostCall, type HostAsk, type HostCall, hostCallFromTool } from "./hostDisk";
import { applyTodoHostCall, isTodoHostTool } from "./hostTodos";
import { completionsSessionId } from "./planSession";

/**
 * A chat turn against the VirtuAI Completions API with host tools applied
 * under the IDE workdir. The VirtuAI server never mounts that folder.
 */

export interface VirtuaiAccount {
	server: string;
	/** Console JWT — agent list / settings webviews. */
	token: string;
	/** CLI login token — Completions and skills sync. */
	cliToken: string;
	workspaceId: string;
	agentId: string;
}

type Emit = (event: PiEvent) => void;

const HOST_TOOLS = [
	{ type: "function", function: { name: "read", parameters: { type: "object" } } },
	{ type: "function", function: { name: "write", parameters: { type: "object" } } },
	{ type: "function", function: { name: "edit", parameters: { type: "object" } } },
	{ type: "function", function: { name: "delete", parameters: { type: "object" } } },
	{ type: "function", function: { name: "grep", parameters: { type: "object" } } },
	{ type: "function", function: { name: "glob", parameters: { type: "object" } } },
	{ type: "function", function: { name: "bash", parameters: { type: "object" } } },
	{ type: "function", function: { name: "todo_list", parameters: { type: "object" } } },
	{ type: "function", function: { name: "todo_write", parameters: { type: "object" } } },
	{ type: "function", function: { name: "todo_add", parameters: { type: "object" } } },
	{ type: "function", function: { name: "todo_update", parameters: { type: "object" } } },
	{ type: "function", function: { name: "todo_remove", parameters: { type: "object" } } },
] as const;

const inflight = new Map<string, AbortController>();

/** Cap tool↔Completions hops so a stuck host loop cannot burn forever. */
export const MAX_VIRTUAI_TOOL_ROUNDS = 48;

const HOST_TOOL_ABORTED =
	"Host tool cancelled: the IDE stopped this turn before the tool finished.";

/**
 * Soft-stop copy from VirtuAI Completions (#437): per-hop token budget pauses
 * with assistant text (not kind:error). Match this exact shape — do not treat
 * wall-clock / identical-host hard errors as compactable.
 */
const PER_HOP_TOKEN_SOFT_STOP = /This Completions hop hit the per-request token budget/i;

/** Shown once when the IDE auto-compacts after a soft-stop, before the follow-up hop. */
export const AUTO_COMPACT_CONTINUE_NOTICE = "\n\nAuto-compacting once, then continuing…\n\n";

/** Follow-up user text after a successful Completions compact of the real thread. */
export const COMPLETIONS_COMPACT_CONTINUE =
	"Continue from where you paused. Do not repeat the token-budget notice.";

/** Completions chat path used for turns and for compacting the session thread. */
export const COMPLETIONS_CHAT_PATH = "/v1/chat/completions";

/**
 * OpenCode-shaped compact prompt. Completions treats this as compaction of the
 * conversation checkpoint for `X-Session-Id`; the hop-local IDE transcript is
 * not the source of truth.
 */
export const COMPLETIONS_COMPACT_PROMPT =
	"Create a new anchored summary. Do not answer the conversation itself. " +
	"Here is the conversation so far:\n\n" +
	"Output exactly the markdown structure. Do not mention the summary process.";

const COMPLETIONS_COMPACT_FAILED =
	/compaction failed|can't compact while|nothing to compact yet|does not support \/compact/i;

/**
 * True when Completions paused this hop on the per-request token soft-stop
 * (continue / `/compact` assistant text from turn_guards.turn_token_budget_message).
 */
export function isCompletionsBudgetSoftStop(text: string): boolean {
	return PER_HOP_TOKEN_SOFT_STOP.test(text);
}

function liveEnv(): Record<string, string | undefined> {
	const proc = Reflect.get(globalThis, "process") as
		| { env?: Record<string, string | undefined> }
		| undefined;
	return proc?.env ?? {};
}

export function virtuaiAccount(
	env: Record<string, string | undefined> = liveEnv(),
): VirtuaiAccount | null {
	const server = env.VIRTUAI_SERVER?.trim().replace(/\/$/, "") ?? "";
	const token = env.VIRTUAI_TOKEN?.trim() ?? "";
	const cliToken = env.VIRTUAI_CLI_TOKEN?.trim() ?? "";
	const workspaceId = env.VIRTUAI_WORKSPACE_ID?.trim() ?? "";
	const agentId = env.VIRTUAI_AGENT_ID?.trim() ?? "";
	if (!server || !token || !cliToken || !workspaceId || !agentId) return null;
	return { server, token, cliToken, workspaceId, agentId };
}

export function virtuaiReady(env?: Record<string, string | undefined>): boolean {
	return virtuaiAccount(env) !== null;
}

/** Console session is enough to own the chat rail; a turn still needs CLI + workdir. */
export function virtuaiOwnsChat(env: Record<string, string | undefined> = liveEnv()): boolean {
	const server = env.VIRTUAI_SERVER?.trim() ?? "";
	const token = env.VIRTUAI_TOKEN?.trim() ?? "";
	const workspaceId = env.VIRTUAI_WORKSPACE_ID?.trim() ?? "";
	return Boolean(server && token && workspaceId);
}

export function abortVirtuaiTurn(sessionId: string): boolean {
	const controller = inflight.get(sessionId);
	if (!controller) return false;
	controller.abort();
	return true;
}

/** True while a Completions hop or host tool is still running for this chat. */
export function virtuaiTurnInFlight(sessionId: string): boolean {
	return inflight.has(sessionId);
}

/** Completions 400 when host resume ids did not match pending interrupts. */
export function isPendingHostActionError(message: string): boolean {
	return /Pending host action requires a tool result/i.test(message);
}

export const VIRTUAI_TURN_BUSY_MESSAGE =
	"Host tools are still running. Wait for this turn to finish.";

/** Completions rejects a deleted/ineligible agent with this copy (opencode_compat). */
export function isUnknownAgentError(message: string): boolean {
	return /Unknown agent/i.test(message);
}

/** Shown when the IDE has no CLI token to call Completions. */
export const VIRTUAI_AUTH_MISSING_MESSAGE = "VirtuAI CLI login is missing. Sign in again.";
/** Shown when Completions rejects the CLI token (HTTP 401). */
export const VIRTUAI_AUTH_EXPIRED_MESSAGE = "VirtuAI session expired. Sign in again.";

/** True for the two errors that need the desktop Sign in recovery, not Try again. */
export function isVirtuaiAuthError(message: string): boolean {
	return (
		message === VIRTUAI_AUTH_MISSING_MESSAGE ||
		message === VIRTUAI_AUTH_EXPIRED_MESSAGE ||
		/VirtuAI CLI login is missing/i.test(message) ||
		/VirtuAI session expired/i.test(message)
	);
}

/** Agent ids Completions will accept for this CLI token's workspace. */
export async function listCompletionsAgentIds(
	account: Pick<VirtuaiAccount, "server" | "cliToken">,
	fetchImpl: CompletionsFetch = fetch,
): Promise<string[]> {
	const response = await fetchImpl(`${account.server}/v1/models`, {
		headers: {
			Authorization: `Bearer ${account.cliToken}`,
			Accept: "application/json",
		},
	});
	if (!response.ok) return [];
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return [];
	}
	if (typeof body !== "object" || body === null) return [];
	const data = "data" in body ? body.data : null;
	if (!Array.isArray(data)) return [];
	const ids: string[] = [];
	for (const item of data) {
		if (typeof item !== "object" || item === null) continue;
		const id = "id" in item && typeof item.id === "string" ? item.id.trim() : "";
		if (id) ids.push(id);
	}
	return ids;
}

/**
 * If `account.agentId` is missing from Completions `/v1/models`, pick the first
 * listed id and write it to `env.VIRTUAI_AGENT_ID` so later turns and the
 * desktop picker stay aligned (same process.env in Electrobun).
 *
 * The Dev agent `<select>` must stay visible so the person can override this
 * heal; silent first-id fallback alone is what made Boomi look "stuck".
 */
export async function healCompletionsAgent(
	account: VirtuaiAccount,
	env: Record<string, string | undefined>,
	fetchImpl: CompletionsFetch = fetch,
): Promise<string | null> {
	const ids = await listCompletionsAgentIds(account, fetchImpl);
	if (ids.length === 0) return null;
	if (account.agentId && ids.includes(account.agentId)) return account.agentId;
	const next = ids[0] ?? null;
	if (!next) return null;
	env.VIRTUAI_AGENT_ID = next;
	return next;
}

/** Narrow fetch used by Completions — tests supply this without DOM `preconnect`. */
export type CompletionsFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface RunVirtuaiTurnOptions {
	env?: Record<string, string | undefined>;
	fetchImpl?: CompletionsFetch;
	/** Absolute IDE workdir. Never sent to VirtuAI as a filesystem root. */
	workdir?: string | null;
	ask?: HostAsk | null;
	apply?: (call: HostCall, workdir: string, ask: HostAsk | null) => Promise<string> | string;
	images?: ImageContent[];
	files?: ChatFileContent[];
}

export interface CompactCompletionsOptions {
	env?: Record<string, string | undefined>;
	fetchImpl?: CompletionsFetch;
	instructions?: string;
	signal?: AbortSignal;
}

export interface CompletionsCompactResult {
	message?: string;
}

export async function runVirtuaiTurn(
	sessionId: string,
	text: string,
	emit: Emit,
	options: RunVirtuaiTurnOptions = {},
): Promise<void> {
	const env = options.env ?? liveEnv();
	const fetchImpl = options.fetchImpl ?? fetch;
	const ask = options.ask ?? null;
	const apply = options.apply ?? applyHostCall;
	const workdir = options.workdir?.trim() || null;
	const media = { images: options.images, files: options.files };

	const settleError = (errorMessage: string) => {
		emit({ type: "agent_start" } as PiEvent);
		emit({ type: "agent_end", messages: [], willRetry: false });
		emit({
			type: "agent_settled",
			terminal: { stopReason: "error", errorMessage },
		});
	};

	if (!workdir) {
		settleError("Open a working directory before chatting with VirtuAI.");
		return;
	}

	const initial = virtuaiAccount(env);
	if (!initial) {
		settleError(
			env.VIRTUAI_CLI_TOKEN?.trim()
				? "No VirtuAI agent is available in this workspace."
				: VIRTUAI_AUTH_MISSING_MESSAGE,
		);
		return;
	}
	// Never send a stale/classic console id: Completions only accepts deep
	// web-chat-eligible agents (`GET /v1/models`). Heal before the first call
	// so the person never sees "Unknown agent".
	const resolvedId = await healCompletionsAgent(initial, env, fetchImpl);
	if (!resolvedId) {
		settleError("No VirtuAI agent is available in this workspace.");
		return;
	}
	let account: VirtuaiAccount = { ...initial, agentId: resolvedId };

	const mediaError = validateCompletionsTurnMedia(media);
	if (mediaError) {
		settleError(mediaError);
		return;
	}

	if (inflight.has(sessionId)) {
		settleError(VIRTUAI_TURN_BUSY_MESSAGE);
		return;
	}

	const controller = new AbortController();
	inflight.set(sessionId, controller);
	emit({ type: "agent_start" } as PiEvent);
	emit({
		type: "message_start",
		message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
	} as PiEvent);
	emit({
		type: "message_start",
		message: { role: "assistant", content: [], stopReason: "stop" },
	} as unknown as PiEvent);

	let answer = "";
	let thinking = "";
	const openTools: { id: string; name: string }[] = [];
	const paint = () => {
		const content = [
			...(thinking.trim() ? [{ type: "thinking" as const, thinking }] : []),
			...openTools.map((tool) => ({
				type: "toolCall" as const,
				id: tool.id,
				name: tool.name,
				arguments: {},
			})),
			...(answer ? [{ type: "text" as const, text: answer }] : []),
		];
		if (content.length === 0) return;
		emit({
			type: "message_update",
			assistantMessageEvent: {
				type: "text",
				partial: { role: "assistant", content, stopReason: "stop" },
			},
		} as unknown as PiEvent);
	};

	const userContent = buildCompletionsUserContent(text, media);
	const messages: Array<Record<string, unknown>> = [
		{
			role: "system",
			content:
				"You are working in the person's local working directory through VirtuAI host tools. " +
				"Use read/write/edit/delete/grep/glob/bash against that folder. " +
				"For multi-step work, prefer todo_list / todo_write / todo_add / todo_update " +
				"(and todo_remove only for agent-authored pending steps) so the Plan rail stays in sync. " +
				"todo_write reconciles groups and preserves user-origin loose items. " +
				"To remove a file, call delete with its path — do not narrate instead of calling tools. " +
				"Keep replies short after tools succeed. Do not invent absolute paths outside the working directory.",
		},
		{ role: "user", content: userContent },
	];

	let healedUnknownAgent = false;
	/** Host tool_calls last received from Completions and not yet resumed. */
	let pendingServerTools: ToolCallSlot[] = [];
	let pendingRoundText = "";
	let toolRounds = 0;
	/** At most one Claude-style auto-compact after a per-hop soft-stop. */
	let autoCompactUsed = false;
	const systemMessage = messages[0];
	try {
		while (!controller.signal.aborted) {
			if (toolRounds >= MAX_VIRTUAI_TOOL_ROUNDS) {
				throw new Error(`VirtuAI host tool loop exceeded ${MAX_VIRTUAI_TOOL_ROUNDS} rounds`);
			}
			toolRounds += 1;
			// `sessionId` here is the IDE chat id (Plan / TodoStore key). Completions
			// may remap via bindVirtuaiConversation — see planSession.ts.
			let roundText = "";
			const live = {
				onText: (piece: string) => {
					roundText += piece;
					answer += piece;
					paint();
				},
				onReasoning: (piece: string) => {
					thinking += piece;
					paint();
				},
			};
			let calls: ToolCallSlot[];
			let finish: string;
			const llmModel = env.VIRTUAI_LLM_MODEL?.trim() ?? "";
			try {
				({ calls, finish } = await postCompletions(
					account,
					messages,
					completionsSessionId(sessionId),
					controller.signal,
					fetchImpl,
					live,
					llmModel,
				));
			} catch (error) {
				// Safety net if the agent disappears between /v1/models and Completions.
				const message = error instanceof Error ? error.message : String(error);
				if (!healedUnknownAgent && isUnknownAgentError(message)) {
					const next = await healCompletionsAgent(account, env, fetchImpl);
					if (next && next !== account.agentId) {
						healedUnknownAgent = true;
						account = { ...account, agentId: next };
						({ calls, finish } = await postCompletions(
							account,
							messages,
							completionsSessionId(sessionId),
							controller.signal,
							fetchImpl,
							live,
							llmModel,
						));
					} else {
						throw error;
					}
				} else {
					throw error;
				}
			}
			rewriteCompletionsUserMediaToRefs(messages);
			if (finish !== "tool_calls" || calls.length === 0) {
				pendingServerTools = [];
				// Soft-stop (#437): compact the real Completions thread once, then one
				// follow-up POST on that shrunk session. Never loops.
				if (
					!autoCompactUsed &&
					!controller.signal.aborted &&
					isCompletionsBudgetSoftStop(roundText)
				) {
					autoCompactUsed = true;
					answer += AUTO_COMPACT_CONTINUE_NOTICE;
					paint();
					emit({ type: "compaction_start", reason: "threshold" } as PiEvent);
					try {
						await compactCompletionsThread(
							account,
							completionsSessionId(sessionId),
							controller.signal,
							fetchImpl,
							llmModel,
						);
						emit({
							type: "compaction_end",
							reason: "threshold",
							result: undefined,
							aborted: false,
							willRetry: true,
						} as PiEvent);
						messages.length = 0;
						if (systemMessage) messages.push(systemMessage);
						messages.push({
							role: "user",
							content: COMPLETIONS_COMPACT_CONTINUE,
						});
						continue;
					} catch (error) {
						const compactError =
							error instanceof Error ? error.message : "Completions compact failed";
						emit({
							type: "compaction_end",
							reason: "threshold",
							result: undefined,
							aborted: controller.signal.aborted,
							willRetry: false,
							errorMessage: compactError,
						} as PiEvent);
						throw error instanceof Error ? error : new Error(compactError);
					}
				}
				break;
			}

			pendingServerTools = calls;
			pendingRoundText = roundText;
			const toolResults: Array<Record<string, unknown>> = [];
			for (const call of calls) {
				if (controller.signal.aborted) break;
				const name = call.function.name || "tool";
				const id = call.id || name;
				openTools.push({ id, name });
				paint();
				let args: Record<string, unknown> = {};
				try {
					args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
				} catch {
					args = {};
				}
				let output: string;
				if (isTodoHostTool(name)) {
					output = applyTodoHostCall(name, args, workdir, sessionId);
					emit({
						type: "tool_execution_end",
						toolCallId: id,
						toolName: name,
						result: { content: [{ type: "text", text: output }] },
						isError: false,
					} as PiEvent);
				} else {
					const host = hostCallFromTool(name, args);
					output = host ? await apply(host, workdir, ask) : `This desktop does not run ${name}.`;
					if (host) {
						emit({
							type: "tool_execution_end",
							toolCallId: id,
							toolName: name,
							result: { content: [{ type: "text", text: output }] },
							isError: false,
						} as PiEvent);
					}
				}
				const index = openTools.findIndex((tool) => tool.id === id);
				if (index >= 0) openTools.splice(index, 1);
				paint();
				toolResults.push({
					role: "tool",
					tool_call_id: id,
					content: output,
				});
			}
			if (controller.signal.aborted) {
				// Fill any tools we did not finish so Completions can clear.
				const done = new Set(toolResults.map((row) => String(row.tool_call_id)));
				for (const call of calls) {
					const id = call.id || call.function.name || "tool";
					if (done.has(id)) continue;
					toolResults.push({
						role: "tool",
						tool_call_id: id,
						content: HOST_TOOL_ABORTED,
					});
				}
				messages.push({
					role: "assistant",
					content: roundText || null,
					tool_calls: calls,
				});
				messages.push(...toolResults);
				await postToolCancel(
					account,
					messages,
					completionsSessionId(sessionId),
					fetchImpl,
					env.VIRTUAI_LLM_MODEL?.trim() ?? "",
				);
				pendingServerTools = [];
				break;
			}
			messages.push({
				role: "assistant",
				content: roundText || null,
				tool_calls: calls,
			});
			messages.push(...toolResults);
			pendingServerTools = [];
		}

		const finalContent = [
			...(thinking.trim() ? [{ type: "thinking" as const, thinking }] : []),
			...(answer ? [{ type: "text" as const, text: answer }] : []),
		];
		emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: finalContent.length ? finalContent : [{ type: "text", text: "" }],
				stopReason: "stop",
			},
		} as PiEvent);
		emit({ type: "agent_end", messages: [], willRetry: false });
		emit({ type: "agent_settled", terminal: null });
	} catch (error) {
		const aborted = controller.signal.aborted;
		const errText = error instanceof Error ? error.message : String(error);
		const pendingHost = !aborted && isPendingHostActionError(errText);
		if ((aborted && pendingServerTools.length > 0) || pendingHost) {
			try {
				const cancelMessages = [...messages];
				if (pendingServerTools.length > 0) {
					const toolResults = pendingServerTools.map((call) => ({
						role: "tool",
						tool_call_id: call.id || call.function.name || "tool",
						content: HOST_TOOL_ABORTED,
					}));
					cancelMessages.push({
						role: "assistant",
						content: pendingRoundText || null,
						tool_calls: pendingServerTools,
					});
					cancelMessages.push(...toolResults);
				}
				// After a resume 400 the tool results are already on `messages`.
				// Re-POST them (or aborted placeholders) so Completions can clear.
				if (pendingServerTools.length > 0 || cancelMessages.some((row) => row.role === "tool")) {
					await postToolCancel(
						account,
						cancelMessages,
						completionsSessionId(sessionId),
						fetchImpl,
						env.VIRTUAI_LLM_MODEL?.trim() ?? "",
					);
				}
			} catch {
				// Best-effort: server self-heal still clears on the next message.
			}
			pendingServerTools = [];
		}
		const message = aborted
			? "Stopped"
			: error instanceof Error
				? error.message
				: "VirtuAI did not answer";
		if (!aborted && (answer || thinking)) paint();
		emit({ type: "agent_end", messages: [], willRetry: false });
		emit({
			type: "agent_settled",
			terminal: aborted ? null : { stopReason: "error", errorMessage: message },
		});
	} finally {
		if (inflight.get(sessionId) === controller) inflight.delete(sessionId);
	}
}

interface ToolCallSlot {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

interface CompletionHandlers {
	onText: (text: string) => void;
	onReasoning: (text: string) => void;
	onFinish: (reason: string) => void;
	onTool: (index: number, patch: { id?: string; name?: string; arguments?: string }) => void;
	onError: (message: string) => void;
}

async function postCompletions(
	account: VirtuaiAccount,
	messages: Array<Record<string, unknown>>,
	sessionId: string,
	signal: AbortSignal,
	fetchImpl: CompletionsFetch,
	live: { onText: (text: string) => void; onReasoning: (text: string) => void },
	llmModel?: string | null,
): Promise<{ calls: ToolCallSlot[]; finish: string }> {
	const body: Record<string, unknown> = {
		model: account.agentId,
		messages,
		tools: HOST_TOOLS,
		stream: true,
	};
	const override = llmModel?.trim() ?? "";
	if (override) body.llm_model = override;
	// Completions uses the CLI token only. Never send workdir / Workspace-ID
	// as a filesystem root — the IDE applies tools locally under workdir.
	const response = await fetchImpl(`${account.server}${COMPLETIONS_CHAT_PATH}`, {
		method: "POST",
		signal,
		headers: {
			Authorization: `Bearer ${account.cliToken}`,
			"X-Session-Id": sessionId,
			"X-VirtuAI-Surface": "ide",
			"Content-Type": "application/json",
			Accept: "text/event-stream",
		},
		body: JSON.stringify(body),
	});
	if (!response.ok || !response.body) {
		throw new Error(await failureText(response));
	}
	return readCompletionStream(response.body, signal, live);
}

/**
 * Compact the real Completions checkpoint for this session. The server owns
 * the transcript; the IDE only names the session and continues on that thread.
 */
export async function compactCompletionsThread(
	account: VirtuaiAccount,
	sessionId: string,
	signal: AbortSignal,
	fetchImpl: CompletionsFetch,
	llmModel?: string | null,
	instructions?: string,
): Promise<CompletionsCompactResult> {
	const extra = instructions?.trim() ?? "";
	const prompt = extra ? `${COMPLETIONS_COMPACT_PROMPT}\n\n${extra}` : COMPLETIONS_COMPACT_PROMPT;
	const body: Record<string, unknown> = {
		model: account.agentId,
		messages: [{ role: "user", content: prompt }],
		tools: [],
		stream: true,
	};
	const override = llmModel?.trim() ?? "";
	if (override) body.llm_model = override;
	const response = await fetchImpl(`${account.server}${COMPLETIONS_CHAT_PATH}`, {
		method: "POST",
		signal,
		headers: {
			Authorization: `Bearer ${account.cliToken}`,
			"X-Session-Id": sessionId,
			"X-VirtuAI-Surface": "ide",
			"Content-Type": "application/json",
			Accept: "text/event-stream",
		},
		body: JSON.stringify(body),
	});
	if (!response.ok || !response.body) {
		throw new Error(await failureText(response));
	}
	let reply = "";
	await readCompletionStream(response.body, signal, {
		onText: (piece) => {
			reply += piece;
		},
		onReasoning: () => {},
	});
	const text = reply.trim();
	if (!text || COMPLETIONS_COMPACT_FAILED.test(text)) {
		throw new Error(text || "Completions compact failed");
	}
	return { message: text };
}

/**
 * Manual `/compact` for a VirtuAI-owned chat: shrink the Completions thread
 * bound to this IDE session. Throws so the composer can show the failure.
 */
export async function compactVirtuaiSession(
	sessionId: string,
	options: CompactCompletionsOptions = {},
): Promise<CompletionsCompactResult> {
	const env = options.env ?? liveEnv();
	const fetchImpl = options.fetchImpl ?? fetch;
	if (inflight.has(sessionId)) {
		throw new Error(VIRTUAI_TURN_BUSY_MESSAGE);
	}
	const initial = virtuaiAccount(env);
	if (!initial) {
		throw new Error(
			env.VIRTUAI_CLI_TOKEN?.trim()
				? "No VirtuAI agent is available in this workspace."
				: VIRTUAI_AUTH_MISSING_MESSAGE,
		);
	}
	const resolvedId = await healCompletionsAgent(initial, env, fetchImpl);
	if (!resolvedId) {
		throw new Error("No VirtuAI agent is available in this workspace.");
	}
	const account: VirtuaiAccount = { ...initial, agentId: resolvedId };
	const signal = options.signal ?? new AbortController().signal;
	return compactCompletionsThread(
		account,
		completionsSessionId(sessionId),
		signal,
		fetchImpl,
		env.VIRTUAI_LLM_MODEL?.trim() ?? "",
		options.instructions,
	);
}

/** Resume pending host tools as cancelled after abort — must not use the aborted signal. */
async function postToolCancel(
	account: VirtuaiAccount,
	messages: Array<Record<string, unknown>>,
	sessionId: string,
	fetchImpl: CompletionsFetch,
	llmModel?: string | null,
): Promise<void> {
	const body: Record<string, unknown> = {
		model: account.agentId,
		messages,
		tools: HOST_TOOLS,
		stream: true,
	};
	const override = llmModel?.trim() ?? "";
	if (override) body.llm_model = override;
	const response = await fetchImpl(`${account.server}${COMPLETIONS_CHAT_PATH}`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${account.cliToken}`,
			"X-Session-Id": sessionId,
			"X-VirtuAI-Surface": "ide",
			"Content-Type": "application/json",
			Accept: "text/event-stream",
		},
		body: JSON.stringify(body),
	});
	if (!response.ok || !response.body) {
		throw new Error(await failureText(response));
	}
	const noop = { onText: () => {}, onReasoning: () => {} };
	await readCompletionStream(response.body, new AbortController().signal, noop);
}

async function readCompletionStream(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	live: { onText: (text: string) => void; onReasoning: (text: string) => void },
): Promise<{ calls: ToolCallSlot[]; finish: string }> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let finish = "stop";
	const slots = new Map<number, ToolCallSlot>();
	const handlers: CompletionHandlers = {
		onText: live.onText,
		onReasoning: live.onReasoning,
		onFinish: (reason) => {
			finish = reason;
		},
		onTool: (index, patch) => {
			const slot = slots.get(index) ?? {
				id: "",
				type: "function",
				function: { name: "", arguments: "" },
			};
			if (patch.id) slot.id = patch.id;
			if (patch.name) slot.function.name += patch.name;
			if (patch.arguments) slot.function.arguments += patch.arguments;
			slots.set(index, slot);
		},
		onError: (message) => {
			throw new Error(message);
		},
	};
	try {
		while (!signal.aborted) {
			const chunk = await reader.read();
			if (chunk.done) break;
			buffer += decoder.decode(chunk.value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) applyCompletionLine(line, handlers);
		}
		if (buffer.trim()) applyCompletionLine(buffer, handlers);
	} finally {
		await reader.cancel().catch(() => {});
	}
	const calls = [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([, slot]) => slot);
	return { calls, finish };
}

function applyCompletionLine(line: string, handlers: CompletionHandlers): void {
	const trimmed = line.trim();
	if (!trimmed.startsWith("data:")) return;
	const data = trimmed.slice(5).trim();
	if (!data || data === "[DONE]") return;
	let payload: unknown;
	try {
		payload = JSON.parse(data);
	} catch {
		return;
	}
	if (typeof payload !== "object" || payload === null) return;
	const event = payload as {
		error?: unknown;
		choices?: Array<{
			finish_reason?: string | null;
			delta?: {
				content?: string | null;
				reasoning_content?: string | null;
				tool_calls?: Array<{
					index?: number;
					id?: string;
					function?: { name?: string; arguments?: string };
				}>;
			};
		}>;
	};
	if (event.error) {
		const err = event.error;
		const message =
			typeof err === "object" && err !== null && "message" in err
				? String((err as { message: unknown }).message)
				: typeof err === "string"
					? err
					: "the server rejected the turn";
		handlers.onError(message);
		return;
	}
	const choice = event.choices?.[0];
	if (!choice) return;
	if (choice.finish_reason) handlers.onFinish(choice.finish_reason);
	const delta = choice.delta || {};
	if (delta.reasoning_content) handlers.onReasoning(String(delta.reasoning_content));
	if (delta.content) handlers.onText(String(delta.content));
	for (const tool of delta.tool_calls || []) {
		handlers.onTool(Number(tool.index || 0), {
			...(tool.id ? { id: tool.id } : {}),
			...(tool.function?.name ? { name: tool.function.name } : {}),
			...(tool.function?.arguments ? { arguments: tool.function.arguments } : {}),
		});
	}
}

async function failureText(response: Response): Promise<string> {
	let detail = "";
	try {
		detail = (await response.text()).slice(0, 2000);
	} catch {
		detail = "";
	}
	if (response.status === 401) return VIRTUAI_AUTH_EXPIRED_MESSAGE;
	const parsed = completionsFailureText(response.status, detail);
	if (parsed) return parsed;
	return `VirtuAI answered HTTP ${response.status}`;
}
