import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent, PiEvent } from "@thinkrail/contracts";
import { TodoStore } from "pi-todos/core";
import { jailPath } from "./hostDisk";
import { listPlanItemsForTest } from "./hostTodos";
import { planSessionId, planStoreRel } from "./planSession";
import { bindVirtuaiConversation } from "./virtuaiHistory";
import {
	AUTO_COMPACT_CONTINUE_NOTICE,
	abortVirtuaiTurn,
	COMPLETIONS_CHAT_PATH,
	COMPLETIONS_COMPACT_CONTINUE,
	COMPLETIONS_COMPACT_PROMPT,
	type CompletionsFetch,
	compactVirtuaiSession,
	healCompletionsAgent,
	isCompletionsBudgetSoftStop,
	isPendingHostActionError,
	isVirtuaiAuthError,
	runVirtuaiTurn,
	VIRTUAI_AUTH_EXPIRED_MESSAGE,
	VIRTUAI_AUTH_MISSING_MESSAGE,
	VIRTUAI_TURN_BUSY_MESSAGE,
	virtuaiAccount,
	virtuaiTurnInFlight,
} from "./virtuaiTurn";

const PER_HOP_SOFT_STOP =
	"This Completions hop hit the per-request token budget " +
	"(1,000,000 ≥ 1,000,000). I paused here so spend stays bounded — " +
	"send another message to continue (the next hop gets a fresh budget), " +
	"or run /compact to shrink the thread. Admins can raise " +
	"VIRTUAI_COMPLETIONS_TURN_MAX_TOKENS.";

const env = {
	VIRTUAI_SERVER: "https://virtuai.test",
	VIRTUAI_TOKEN: "console-jwt",
	VIRTUAI_CLI_TOKEN: "cli-token",
	VIRTUAI_WORKSPACE_ID: "4",
	VIRTUAI_AGENT_ID: "agent-1",
};

function stream(chunks: string[]): Response {
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
				controller.close();
			},
		}),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

function completionChunks(text: string, finish = "stop"): string[] {
	return [
		`data: ${JSON.stringify({
			choices: [{ delta: { content: text }, finish_reason: finish }],
		})}\n`,
		"data: [DONE]\n",
	];
}

/** Every turn probes Completions eligibility first; answer with the env agent id. */
function withModels(inner: CompletionsFetch, agentId = env.VIRTUAI_AGENT_ID): CompletionsFetch {
	return (async (url: string, init?: RequestInit) => {
		if (String(url).endsWith("/v1/models")) {
			return new Response(
				JSON.stringify({
					object: "list",
					data: [{ id: agentId, object: "model", name: agentId }],
				}),
			);
		}
		return inner(url, init);
	}) as CompletionsFetch;
}

test("an account needs the server, console token, CLI token, workspace and an agent", () => {
	expect(virtuaiAccount(env)?.agentId).toBe("agent-1");
	expect(virtuaiAccount({ ...env, VIRTUAI_TOKEN: "" })).toBeNull();
	expect(virtuaiAccount({ ...env, VIRTUAI_CLI_TOKEN: "" })).toBeNull();
});

test("missing workdir settles without calling Completions", async () => {
	const events: PiEvent[] = [];
	let called = false;
	const fetchImpl = (() => {
		called = true;
		return Promise.resolve(new Response(""));
	}) as CompletionsFetch;
	await runVirtuaiTurn("local-noworkdir", "hello", (event) => events.push(event), {
		env,
		fetchImpl,
		workdir: null,
	});
	expect(called).toBe(false);
	const settled = events.at(-1);
	expect(settled?.type).toBe("agent_settled");
	if (settled?.type === "agent_settled")
		expect(settled.terminal?.errorMessage).toContain("working directory");
});

test("a Completions reply is painted and never sends workdir on the wire", async () => {
	const events: PiEvent[] = [];
	const bodies: string[] = [];
	const headersSeen: string[] = [];
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-workdir-"));
	const fetchImpl = withModels(async (url: string, init?: RequestInit) => {
		expect(url).toBe("https://virtuai.test/v1/chat/completions");
		const headers = new Headers(init?.headers);
		expect(headers.get("Authorization")).toBe("Bearer cli-token");
		expect(headers.get("X-VirtuAI-Surface")).toBe("ide");
		expect(headers.get("Workspace-ID")).toBeNull();
		headersSeen.push(headers.get("Authorization") || "");
		const body = String(init?.body ?? "");
		bodies.push(body);
		expect(body).not.toContain("workdir");
		expect(body).not.toContain(workdir);
		expect(JSON.parse(body).model).toBe("agent-1");
		return stream(completionChunks("Hi"));
	});
	await runVirtuaiTurn("local-1", "hello", (event) => events.push(event), {
		env,
		fetchImpl,
		workdir,
	});
	const updates = events.filter((event) => event.type === "message_update");
	expect(updates.length).toBeGreaterThanOrEqual(1);
	expect(events.at(-1)).toEqual({ type: "agent_settled", terminal: null });
	expect(headersSeen[0]).toBe("Bearer cli-token");
});

test("VIRTUAI_LLM_MODEL is sent as Completions llm_model", async () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-llm-"));
	const captured = { body: null as Record<string, unknown> | null };
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		captured.body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		return stream(completionChunks("ok"));
	});
	await runVirtuaiTurn("local-llm", "hello", () => {}, {
		env: { ...env, VIRTUAI_LLM_MODEL: "claude-sonnet-4-6" },
		fetchImpl,
		workdir,
	});
	expect(captured.body?.model).toBe("agent-1");
	expect(captured.body?.llm_model).toBe("claude-sonnet-4-6");
});

test("reasoning_content streams as a Thinking block while the turn runs", async () => {
	const events: PiEvent[] = [];
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-think-"));
	const fetchImpl = withModels(async () =>
		stream([
			`data: ${JSON.stringify({
				choices: [{ delta: { reasoning_content: "Delete with the tool." } }],
			})}\n`,
			`data: ${JSON.stringify({
				choices: [{ delta: { content: "Deleted." }, finish_reason: "stop" }],
			})}\n`,
			"data: [DONE]\n",
		]),
	);
	await runVirtuaiTurn("local-think", "delete them", (event) => events.push(event), {
		env,
		fetchImpl,
		workdir,
	});
	const updates = events.filter((event) => event.type === "message_update");
	expect(updates.length).toBeGreaterThanOrEqual(2);
	const first = updates[0];
	expect(first?.type).toBe("message_update");
	if (first?.type === "message_update") {
		const partial = (
			first.assistantMessageEvent as {
				partial?: { content?: Array<{ type: string; thinking?: string; text?: string }> };
			}
		).partial;
		expect(partial?.content?.[0]).toEqual({
			type: "thinking",
			thinking: "Delete with the tool.",
		});
	}
	const last = updates.at(-1);
	if (last?.type === "message_update") {
		const partial = (
			last.assistantMessageEvent as {
				partial?: { content?: Array<{ type: string; thinking?: string; text?: string }> };
			}
		).partial;
		expect(partial?.content).toEqual([
			{ type: "thinking", thinking: "Delete with the tool." },
			{ type: "text", text: "Deleted." },
		]);
	}
});

test("tool calls apply under the workdir and continue the Completions loop", async () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-tools-"));
	writeFileSync(join(workdir, "note.txt"), "hello-file");
	const events: PiEvent[] = [];
	let round = 0;
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		round += 1;
		const body = JSON.parse(String(init?.body ?? "{}")) as {
			messages: Array<{ role: string; content?: string | null; tool_call_id?: string }>;
		};
		if (round === 1) {
			return stream([
				`data: ${JSON.stringify({
					choices: [
						{
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "call-1",
										function: {
											name: "read",
											arguments: JSON.stringify({ path: "note.txt" }),
										},
									},
								],
							},
							finish_reason: "tool_calls",
						},
					],
				})}\n`,
				"data: [DONE]\n",
			]);
		}
		const tool = body.messages.find((message) => message.role === "tool");
		expect(tool?.content).toBe("hello-file");
		expect(JSON.stringify(body)).not.toMatch(/"workdir"|"root"/);
		return stream(completionChunks("done"));
	});
	await runVirtuaiTurn("local-tools", "read it", (event) => events.push(event), {
		env,
		fetchImpl,
		workdir,
	});
	expect(events.at(-1)).toEqual({ type: "agent_settled", terminal: null });
	expect(round).toBe(2);
});

test("abort after host tool_calls posts cancel results so Completions can clear", async () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-abort-"));
	writeFileSync(join(workdir, "note.txt"), "x");
	const bodies: Array<{
		messages: Array<{ role: string; content?: string | null; tool_call_id?: string }>;
	}> = [];
	let round = 0;
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		round += 1;
		const body = JSON.parse(String(init?.body ?? "{}")) as (typeof bodies)[number];
		bodies.push(body);
		if (round === 1) {
			return stream([
				`data: ${JSON.stringify({
					choices: [
						{
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "call-abort",
										function: {
											name: "read",
											arguments: JSON.stringify({ path: "note.txt" }),
										},
									},
								],
							},
							finish_reason: "tool_calls",
						},
					],
				})}\n`,
				"data: [DONE]\n",
			]);
		}
		return stream(completionChunks("cancelled-ok"));
	});
	await runVirtuaiTurn("local-abort", "read it", () => {}, {
		env,
		fetchImpl,
		workdir,
		apply: async () => {
			abortVirtuaiTurn("local-abort");
			return "Host tool cancelled: the IDE stopped this turn before the tool finished.";
		},
	});
	expect(round).toBeGreaterThanOrEqual(2);
	const cancelBody = bodies.find((body) =>
		body.messages.some(
			(message) =>
				message.role === "tool" &&
				message.tool_call_id === "call-abort" &&
				String(message.content || "")
					.toLowerCase()
					.includes("cancelled"),
		),
	);
	expect(cancelBody).toBeDefined();
});

test("Pending-host 400 on resume posts cancel so Completions can clear", async () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-pending-"));
	writeFileSync(join(workdir, "note.txt"), "x");
	const bodies: Array<{
		messages: Array<{ role: string; content?: string | null; tool_call_id?: string }>;
	}> = [];
	let round = 0;
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		round += 1;
		const body = JSON.parse(String(init?.body ?? "{}")) as (typeof bodies)[number];
		bodies.push(body);
		if (round === 1) {
			return stream([
				`data: ${JSON.stringify({
					choices: [
						{
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "call-pending",
										function: {
											name: "read",
											arguments: JSON.stringify({ path: "note.txt" }),
										},
									},
								],
							},
							finish_reason: "tool_calls",
						},
					],
				})}\n`,
				"data: [DONE]\n",
			]);
		}
		if (round === 2) {
			return new Response("Pending host action requires a tool result.", {
				status: 400,
			});
		}
		return stream(completionChunks("cleared"));
	});
	const events: PiEvent[] = [];
	await runVirtuaiTurn("local-pending", "read it", (event) => events.push(event), {
		env,
		fetchImpl,
		workdir,
		apply: () => "hello-file",
	});
	expect(round).toBeGreaterThanOrEqual(3);
	expect(
		bodies[2]?.messages.some(
			(message) => message.role === "tool" && message.tool_call_id === "call-pending",
		),
	).toBe(true);
	const settled = events.at(-1) as { type?: string; terminal?: { errorMessage?: string } };
	expect(settled.type).toBe("agent_settled");
	expect(isPendingHostActionError(settled.terminal?.errorMessage ?? "")).toBe(true);
});

test("a second user message is refused while host tools are in flight", async () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-busy-"));
	writeFileSync(join(workdir, "note.txt"), "x");
	let releaseApply: (() => void) | undefined;
	const applyGate = new Promise<void>((resolve) => {
		releaseApply = resolve;
	});
	let startedApply: (() => void) | undefined;
	const applyStarted = new Promise<void>((resolve) => {
		startedApply = resolve;
	});
	const fetchImpl = withModels(async () => {
		return stream([
			`data: ${JSON.stringify({
				choices: [
					{
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call-busy",
									function: {
										name: "read",
										arguments: JSON.stringify({ path: "note.txt" }),
									},
								},
							],
						},
						finish_reason: "tool_calls",
					},
				],
			})}\n`,
			"data: [DONE]\n",
		]);
	});
	const first = runVirtuaiTurn("local-busy", "read it", () => {}, {
		env,
		fetchImpl,
		workdir,
		apply: async () => {
			startedApply?.();
			await applyGate;
			return "hello-file";
		},
	});
	await applyStarted;
	expect(virtuaiTurnInFlight("local-busy")).toBe(true);
	const secondEvents: PiEvent[] = [];
	await runVirtuaiTurn("local-busy", "Como vas?", (event) => secondEvents.push(event), {
		env,
		fetchImpl,
		workdir,
	});
	const settled = secondEvents.at(-1) as {
		type?: string;
		terminal?: { errorMessage?: string };
	};
	expect(settled.terminal?.errorMessage).toBe(VIRTUAI_TURN_BUSY_MESSAGE);
	releaseApply?.();
	abortVirtuaiTurn("local-busy");
	await first;
});

test("path jail refuses paths outside the workdir", () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-jail-"));
	mkdirSync(join(workdir, "src"));
	expect(jailPath(workdir, "src/a.ts")).toBe(join(workdir, "src/a.ts"));
	expect(jailPath(workdir, "../outside")).toBeNull();
	expect(jailPath(workdir, "/etc/passwd")).toBeNull();
});

test("a stale agent id is replaced from /v1/models before Completions is called", async () => {
	const events: PiEvent[] = [];
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-heal-"));
	const turnEnv = { ...env, VIRTUAI_AGENT_ID: "bom-specialist-gone" };
	let completions = 0;
	let modelsCalls = 0;
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		if (String(url).endsWith("/v1/models")) {
			modelsCalls += 1;
			return new Response(
				JSON.stringify({
					object: "list",
					data: [{ id: "agent-alive", object: "model", name: "Alive" }],
				}),
			);
		}
		completions += 1;
		const body = JSON.parse(String(init?.body ?? "{}"));
		expect(body.model).toBe("agent-alive");
		expect(body.model).not.toBe("bom-specialist-gone");
		return stream(completionChunks("OK"));
	}) as CompletionsFetch;
	await runVirtuaiTurn("local-heal", "hello", (event) => events.push(event), {
		env: turnEnv,
		fetchImpl,
		workdir,
	});
	expect(modelsCalls).toBeGreaterThanOrEqual(1);
	expect(completions).toBe(1);
	expect(turnEnv.VIRTUAI_AGENT_ID).toBe("agent-alive");
	expect(events.at(-1)).toEqual({ type: "agent_settled", terminal: null });
});

test("Unknown agent mid-flight still heals once and retries Completions", async () => {
	const events: PiEvent[] = [];
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-heal-race-"));
	const turnEnv = { ...env, VIRTUAI_AGENT_ID: "agent-alive" };
	let completions = 0;
	let modelsCalls = 0;
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		if (String(url).endsWith("/v1/models")) {
			modelsCalls += 1;
			const id = modelsCalls === 1 ? "agent-alive" : "agent-next";
			return new Response(
				JSON.stringify({ object: "list", data: [{ id, object: "model", name: id }] }),
			);
		}
		completions += 1;
		const body = JSON.parse(String(init?.body ?? "{}"));
		if (completions === 1) {
			expect(body.model).toBe("agent-alive");
			return new Response(
				JSON.stringify({
					detail: "Unknown agent 'agent-alive'. Call GET /v1/models for workspace agents.",
				}),
				{ status: 404 },
			);
		}
		expect(body.model).toBe("agent-next");
		return stream(completionChunks("OK"));
	}) as CompletionsFetch;
	await runVirtuaiTurn("local-heal-race", "hello", (event) => events.push(event), {
		env: turnEnv,
		fetchImpl,
		workdir,
	});
	expect(completions).toBe(2);
	expect(turnEnv.VIRTUAI_AGENT_ID).toBe("agent-next");
	expect(events.at(-1)).toEqual({ type: "agent_settled", terminal: null });
});

test("a server error settles the turn instead of asking for a provider key", async () => {
	const events: PiEvent[] = [];
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-err-"));
	const fetchImpl = withModels(
		async () => new Response(JSON.stringify({ detail: "nope" }), { status: 500 }),
	);
	await runVirtuaiTurn("local-2", "hello", (event) => events.push(event), {
		env,
		fetchImpl,
		workdir,
	});
	const settled = events.at(-1);
	expect(settled?.type).toBe("agent_settled");
	if (settled?.type === "agent_settled") expect(settled.terminal?.errorMessage).toContain("nope");
});

test("auth error helpers match the settle and 401 copy", () => {
	expect(isVirtuaiAuthError(VIRTUAI_AUTH_MISSING_MESSAGE)).toBe(true);
	expect(isVirtuaiAuthError(VIRTUAI_AUTH_EXPIRED_MESSAGE)).toBe(true);
	expect(isVirtuaiAuthError("No VirtuAI agent is available in this workspace.")).toBe(false);
});

test("soft-stop detector matches #437 per-hop copy only", () => {
	expect(isCompletionsBudgetSoftStop(PER_HOP_SOFT_STOP)).toBe(true);
	expect(
		isCompletionsBudgetSoftStop(
			"This conversation hit the Completions net-new token budget (1 ≥ 1).",
		),
	).toBe(false);
	expect(
		isCompletionsBudgetSoftStop("This Completions turn hit the wall-clock limit (600s)."),
	).toBe(false);
	expect(isCompletionsBudgetSoftStop("ordinary assistant prose")).toBe(false);
});

function isCompactBody(body: Record<string, unknown>): boolean {
	return Array.isArray(body.tools) && body.tools.length === 0;
}

test("per-hop soft-stop auto-compacts the Completions thread then continues", async () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-autocompact-"));
	const events: PiEvent[] = [];
	const calls: Array<{ url: string; sessionId: string | null; body: Record<string, unknown> }> = [];
	let releaseCompact = () => {};
	const compactGate = new Promise<void>((resolve) => {
		releaseCompact = resolve;
	});
	const fetchImpl = withModels(async (url: string, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		calls.push({
			url: String(url),
			sessionId: new Headers(init?.headers).get("X-Session-Id"),
			body,
		});
		if (isCompactBody(body)) {
			expect(String(url).endsWith(COMPLETIONS_CHAT_PATH)).toBe(true);
			const prompt = String(
				(body.messages as Array<{ content?: string }> | undefined)?.[0]?.content || "",
			);
			expect(prompt).toContain("anchored summary");
			expect(events.some((event) => event.type === "compaction_start")).toBe(true);
			expect(events.some((event) => event.type === "compaction_end")).toBe(false);
			await compactGate;
			return stream(completionChunks("## Objective\n- keep building"));
		}
		if (calls.length === 1) {
			expect(Array.isArray(body.tools) && (body.tools as unknown[]).length > 0).toBe(true);
			return stream(completionChunks(PER_HOP_SOFT_STOP));
		}
		expect(Array.isArray(body.tools) && (body.tools as unknown[]).length > 0).toBe(true);
		const messages = body.messages as Array<{ role: string; content?: string | null }>;
		const continueMsg = messages.find((message) => message.role === "user");
		expect(String(continueMsg?.content || "")).toBe(COMPLETIONS_COMPACT_CONTINUE);
		expect(String(continueMsg?.content || "")).not.toContain("anchored summary");
		return stream(completionChunks("Resumed after compact."));
	});
	const turn = runVirtuaiTurn(
		"local-autocompact",
		"build the feature",
		(event) => events.push(event),
		{
			env,
			fetchImpl,
			workdir,
		},
	);
	const deadline = Date.now() + 2000;
	while (!events.some((event) => event.type === "compaction_start")) {
		if (Date.now() > deadline) throw new Error("compaction_start never published");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	expect(events.some((event) => event.type === "compaction_end")).toBe(false);
	releaseCompact();
	await turn;
	expect(calls.map((call) => call.url.replace(env.VIRTUAI_SERVER, ""))).toEqual([
		COMPLETIONS_CHAT_PATH,
		COMPLETIONS_CHAT_PATH,
		COMPLETIONS_CHAT_PATH,
	]);
	expect(calls.every((call) => call.sessionId === "local-autocompact")).toBe(true);
	const compactEnd = events.find((event) => event.type === "compaction_end");
	expect(compactEnd?.type).toBe("compaction_end");
	if (compactEnd?.type === "compaction_end") {
		expect(compactEnd.errorMessage).toBeUndefined();
		expect(compactEnd.willRetry).toBe(true);
	}
	expect(events.at(-1)).toEqual({ type: "agent_settled", terminal: null });
	const updates = events.filter((event) => event.type === "message_update");
	const last = updates.at(-1);
	expect(last?.type).toBe("message_update");
	if (last?.type === "message_update") {
		const partial = (
			last.assistantMessageEvent as {
				partial?: { content?: Array<{ type: string; text?: string }> };
			}
		).partial;
		const text = partial?.content?.find((part) => part.type === "text")?.text || "";
		expect(text).toContain(PER_HOP_SOFT_STOP.slice(0, 40));
		expect(text).toContain(AUTO_COMPACT_CONTINUE_NOTICE.trim());
		expect(text).toContain("Resumed after compact.");
	}
});

test("soft-stop auto-compact runs at most once even if the follow-up soft-stops again", async () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-autocompact-once-"));
	let completions = 0;
	let compacts = 0;
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		if (isCompactBody(body)) {
			compacts += 1;
			return stream(completionChunks("summary"));
		}
		completions += 1;
		return stream(completionChunks(PER_HOP_SOFT_STOP));
	});
	await runVirtuaiTurn("local-autocompact-once", "keep going", () => {}, {
		env,
		fetchImpl,
		workdir,
	});
	// soft-stop → compact → soft-stop again → stop (no second compact)
	expect(completions).toBe(2);
	expect(compacts).toBe(1);
});

test("failed Completions compact settles the turn as an error", async () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-autocompact-fail-"));
	const events: PiEvent[] = [];
	let completions = 0;
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		if (isCompactBody(body)) {
			return stream(
				completionChunks(
					"Compaction failed; the conversation was left as it was. Try again in a moment.",
				),
			);
		}
		completions += 1;
		return stream(completionChunks(PER_HOP_SOFT_STOP));
	});
	await runVirtuaiTurn(
		"local-autocompact-fail",
		"build the feature",
		(event) => events.push(event),
		{
			env,
			fetchImpl,
			workdir,
		},
	);
	expect(completions).toBe(1);
	expect(events.some((event) => event.type === "compaction_start")).toBe(true);
	const compactEnd = events.find((event) => event.type === "compaction_end");
	expect(compactEnd?.type).toBe("compaction_end");
	if (compactEnd?.type === "compaction_end") {
		expect(compactEnd.errorMessage).toMatch(/Compaction failed/);
	}
	const settled = events.at(-1);
	expect(settled?.type).toBe("agent_settled");
	if (settled?.type === "agent_settled") {
		expect(settled.terminal?.stopReason).toBe("error");
		expect(settled.terminal?.errorMessage).toMatch(/Compaction failed/);
	}
});

test("manual Completions compact posts the bound session id, not a hop-local dump", async () => {
	const ideSession = "ide-manual-compact";
	const virtuaiSession = "conv-compact-bound";
	bindVirtuaiConversation(ideSession, virtuaiSession);
	const seen: { url: string; sessionId: string | null; body: Record<string, unknown> }[] = [];
	const fetchImpl = withModels(async (url: string, init?: RequestInit) => {
		seen.push({
			url: String(url),
			sessionId: new Headers(init?.headers).get("X-Session-Id"),
			body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
		});
		return stream(completionChunks("Conversation compacted"));
	});
	const result = await compactVirtuaiSession(ideSession, {
		env,
		fetchImpl,
		instructions: "keep filenames",
	});
	expect(result.message).toBe("Conversation compacted");
	expect(seen).toHaveLength(1);
	expect(seen[0]?.url).toBe(`${env.VIRTUAI_SERVER}${COMPLETIONS_CHAT_PATH}`);
	expect(seen[0]?.sessionId).toBe(virtuaiSession);
	expect(seen[0]?.body.tools).toEqual([]);
	const prompt = String(
		(seen[0]?.body.messages as Array<{ content?: string }> | undefined)?.[0]?.content || "",
	);
	expect(prompt).toContain(COMPLETIONS_COMPACT_PROMPT);
	expect(prompt).toContain("keep filenames");
	expect(prompt).not.toContain("[user]:");
});

test("a signed-in workspace with no agent does not ask Pi for a key", async () => {
	const events: PiEvent[] = [];
	let called = false;
	const fetchImpl = (() => {
		called = true;
		return Promise.resolve(new Response(""));
	}) as CompletionsFetch;
	await runVirtuaiTurn("local-3", "hello", (event) => events.push(event), {
		env: { ...env, VIRTUAI_AGENT_ID: "" },
		fetchImpl,
		workdir: mkdtempSync(join(tmpdir(), "virtuai-noagent-")),
	});
	expect(called).toBe(false);
	const settled = events.at(-1);
	expect(settled?.type).toBe("agent_settled");
	if (settled?.type === "agent_settled")
		expect(settled.terminal?.errorMessage).toMatch(/No VirtuAI agent|CLI login/);
});

test("after a history bind, Completions uses the VirtuAI id but the plan key stays the IDE id", async () => {
	const ideSession = "ide-plan-phase1";
	const virtuaiSession = "conv-from-server";
	bindVirtuaiConversation(ideSession, virtuaiSession);
	expect(planSessionId(ideSession)).toBe(ideSession);
	expect(planStoreRel(ideSession)).toContain(ideSession);
	expect(planStoreRel(ideSession)).not.toContain(virtuaiSession);

	const sessionHeader = { value: null as string | null };
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		sessionHeader.value = new Headers(init?.headers).get("X-Session-Id");
		return stream(completionChunks("ok"));
	});
	await runVirtuaiTurn(ideSession, "hello", () => {}, {
		env,
		fetchImpl,
		workdir: mkdtempSync(join(tmpdir(), "virtuai-bind-")),
	});
	expect(sessionHeader.value).toBe(virtuaiSession);
});

test("todo_write from Completions writes the IDE plan file and keeps user items", async () => {
	const ideSession = "ide-todo-turn";
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-todos-"));
	new TodoStore(workdir, ideSession).add({ title: "User seed", origin: "user" });

	let round = 0;
	const fetchImpl = withModels(async () => {
		round += 1;
		if (round === 1) {
			return stream([
				`data: ${JSON.stringify({
					choices: [
						{
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "call-todo",
										function: {
											name: "todo_write",
											arguments: JSON.stringify({
												groups: [
													{
														title: "Demo",
														todos: [{ title: "From agent" }],
													},
												],
											}),
										},
									},
								],
							},
							finish_reason: "tool_calls",
						},
					],
				})}\n`,
				"data: [DONE]\n",
			]);
		}
		return stream(completionChunks("Plan updated."));
	});

	const events: PiEvent[] = [];
	await runVirtuaiTurn(ideSession, "plan it", (event) => events.push(event), {
		env,
		fetchImpl,
		workdir,
	});
	expect(events.some((event) => event.type === "tool_execution_end")).toBe(true);
	const items = listPlanItemsForTest(workdir, ideSession);
	expect(items.some((todo) => todo.title === "User seed" && todo.origin === "user")).toBe(true);
	expect(items.some((todo) => todo.title === "From agent")).toBe(true);
	expect(events.at(-1)).toEqual({ type: "agent_settled", terminal: null });
});

const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function pngImage(): ImageContent {
	return { type: "image", mimeType: "image/png", data: PNG_1X1 };
}

function attRefForBase64(data: string): string {
	return `att_${createHash("sha256").update(Buffer.from(data, "base64")).digest("hex")}`;
}

function toolCallChunks(id: string, name: string, args: Record<string, unknown>): string[] {
	return [
		`data: ${JSON.stringify({
			choices: [
				{
					delta: {
						tool_calls: [
							{
								index: 0,
								id,
								function: { name, arguments: JSON.stringify(args) },
							},
						],
					},
					finish_reason: "tool_calls",
				},
			],
		})}\n`,
		"data: [DONE]\n",
	];
}

test("text-only Completions user content stays a string", async () => {
	const captured = { content: null as unknown };
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as {
			messages: Array<{ role: string; content?: unknown }>;
		};
		captured.content = body.messages.find((message) => message.role === "user")?.content;
		return stream(completionChunks("ok"));
	});
	await runVirtuaiTurn("local-text-only", "hello", () => {}, {
		env,
		fetchImpl,
		workdir: mkdtempSync(join(tmpdir(), "virtuai-text-only-")),
	});
	expect(captured.content).toBe("hello");
});

test("composer images reach the Completions body as image_url data URLs", async () => {
	const captured = { content: null as unknown };
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as {
			messages: Array<{ role: string; content?: unknown }>;
		};
		captured.content = body.messages.find((message) => message.role === "user")?.content;
		return stream(completionChunks("saw it"));
	});
	await runVirtuaiTurn("local-image", "what is this?", () => {}, {
		env,
		fetchImpl,
		workdir: mkdtempSync(join(tmpdir(), "virtuai-image-")),
		images: [pngImage()],
	});
	expect(Array.isArray(captured.content)).toBe(true);
	const parts = captured.content as Array<Record<string, unknown>>;
	expect(parts[0]).toEqual({ type: "text", text: "what is this?" });
	expect(parts[1]).toEqual({
		type: "image_url",
		image_url: { url: `data:image/png;base64,${PNG_1X1}` },
	});
});

test("composer files reach the Completions body as file data URLs", async () => {
	const pdf = Buffer.from("%PDF-1.4 test").toString("base64");
	const captured = { content: null as unknown };
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as {
			messages: Array<{ role: string; content?: unknown }>;
		};
		captured.content = body.messages.find((message) => message.role === "user")?.content;
		return stream(completionChunks("read pdf"));
	});
	await runVirtuaiTurn("local-pdf", "summarize", () => {}, {
		env,
		fetchImpl,
		workdir: mkdtempSync(join(tmpdir(), "virtuai-pdf-")),
		files: [{ type: "file", filename: "notes.pdf", mimeType: "application/pdf", data: pdf }],
	});
	expect(Array.isArray(captured.content)).toBe(true);
	const parts = captured.content as Array<Record<string, unknown>>;
	expect(parts).toContainEqual({
		type: "file",
		file: { filename: "notes.pdf", file_data: `data:application/pdf;base64,${pdf}` },
	});
});

test("tool hops rewrite attached media to att_ refs and do not resend base64", async () => {
	const workdir = mkdtempSync(join(tmpdir(), "virtuai-hop-media-"));
	writeFileSync(join(workdir, "note.txt"), "hello-file");
	const bodies: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];
	let round = 0;
	const fetchImpl = withModels(async (_url: string, init?: RequestInit) => {
		round += 1;
		const body = JSON.parse(String(init?.body ?? "{}")) as (typeof bodies)[number];
		bodies.push(body);
		if (round === 1) return stream(toolCallChunks("call-media", "read", { path: "note.txt" }));
		return stream(completionChunks("done"));
	});
	await runVirtuaiTurn("local-hop-media", "look", () => {}, {
		env,
		fetchImpl,
		workdir,
		images: [pngImage()],
	});
	expect(round).toBe(2);
	const firstUser = bodies[0]?.messages.find((message) => message.role === "user");
	expect(JSON.stringify(firstUser?.content)).toContain(PNG_1X1);
	const hopUser = bodies[1]?.messages.find((message) => message.role === "user");
	const hopJson = JSON.stringify(hopUser?.content);
	expect(hopJson).not.toContain(PNG_1X1);
	expect(hopJson).toContain(attRefForBase64(PNG_1X1));
	expect(hopUser?.content).toEqual([
		{ type: "text", text: "look" },
		{ type: "virtuai_attachment", ref: attRefForBase64(PNG_1X1) },
	]);
});

test("Completions multimodal 400 detail is surfaced, not dropped", async () => {
	const events: PiEvent[] = [];
	const fetchImpl = withModels(async () => {
		return new Response(JSON.stringify({ detail: "This model cannot see images." }), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
	});
	await runVirtuaiTurn("local-media-400", "see this", (event) => events.push(event), {
		env,
		fetchImpl,
		workdir: mkdtempSync(join(tmpdir(), "virtuai-media-400-")),
		images: [pngImage()],
	});
	const settled = events.at(-1);
	expect(settled?.type).toBe("agent_settled");
	if (settled?.type === "agent_settled") {
		expect(settled.terminal?.stopReason).toBe("error");
		expect(settled.terminal?.errorMessage).toContain("This model cannot see images.");
	}
});

test("more than three attachments are rejected before Completions is called", async () => {
	const events: PiEvent[] = [];
	let completionsCalled = false;
	const fetchImpl = withModels(async () => {
		completionsCalled = true;
		return stream(completionChunks("nope"));
	});
	const images = [pngImage(), pngImage(), pngImage(), pngImage()];
	await runVirtuaiTurn("local-too-many", "too many", (event) => events.push(event), {
		env,
		fetchImpl,
		workdir: mkdtempSync(join(tmpdir(), "virtuai-too-many-")),
		images,
	});
	expect(completionsCalled).toBe(false);
	const settled = events.at(-1);
	expect(settled?.type).toBe("agent_settled");
	if (settled?.type === "agent_settled") {
		expect(settled.terminal?.errorMessage).toMatch(/3/);
	}
});

test("healCompletionsAgent keeps a Completions-listed sticky agent", async () => {
	const local = { ...env };
	const account = virtuaiAccount(local);
	if (!account) throw new Error("expected account");
	const healed = await healCompletionsAgent(account, local, withModels(fetch));
	expect(healed).toBe("agent-1");
	expect(local.VIRTUAI_AGENT_ID).toBe("agent-1");
});

test("healCompletionsAgent rewrites a missing sticky to the first Completions id", async () => {
	const local = { ...env, VIRTUAI_AGENT_ID: "classic-gone" };
	const account = virtuaiAccount(local);
	if (!account) throw new Error("expected account");
	const fetchImpl = withModels(fetch, "boomi-integration-lead-0b7d1a1d");
	const healed = await healCompletionsAgent(account, local, fetchImpl);
	expect(healed).toBe("boomi-integration-lead-0b7d1a1d");
	expect(local.VIRTUAI_AGENT_ID).toBe("boomi-integration-lead-0b7d1a1d");
});
