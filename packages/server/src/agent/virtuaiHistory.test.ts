import { expect, test } from "bun:test";
import {
	bindFromHistorySession,
	bindVirtuaiConversation,
	clearVirtuaiConversationBindings,
	completionsBindId,
	conversationToPromptHit,
	isOpencodeHistorySession,
	mergeHistoryPromptHits,
	messagesToTranscript,
	opencodeHistorySessionId,
	opencodeHubToPromptHit,
	opencodeRowId,
	searchVirtuaiConversations,
	virtuaiConversationFor,
	virtuaiHistoryAccount,
} from "./virtuaiHistory";
import type { CompletionsFetch } from "./virtuaiTurn";

const env = {
	VIRTUAI_SERVER: "https://virtuai.test",
	VIRTUAI_TOKEN: "jwt",
	VIRTUAI_WORKSPACE_ID: "4",
	VIRTUAI_AGENT_ID: "agent-1",
};

test("history account needs console JWT and agent", () => {
	expect(virtuaiHistoryAccount(env)?.agentId).toBe("agent-1");
	expect(virtuaiHistoryAccount({ ...env, VIRTUAI_TOKEN: "" })).toBeNull();
});

test("opencode history ids encode channel and bind session ULID only", () => {
	expect(isOpencodeHistorySession("opencode:01abc")).toBe(true);
	expect(isOpencodeHistorySession("web_chat_1")).toBe(false);
	expect(completionsBindId("opencode:01abc::agent-1", "agent-1")).toBe("01abc");
	expect(completionsBindId("opencode:01abc", "agent-1")).toBe("01abc");
	expect(completionsBindId("web_chat_9", "agent-1")).toBe("web_chat_9");
	expect(opencodeRowId("opencode:01abc", "agent-1")).toBe("01abc::agent-1");
	expect(opencodeHistorySessionId("01abc")).toBe("opencode:01abc");
});

test("searchVirtuaiConversations merges web_chat and opencode by recency", async () => {
	const fetchImpl = (async (url: string) => {
		if (url.includes("/api/web-chat/conversations/")) {
			return new Response(
				JSON.stringify([
					{
						id: 9,
						session_id: "web_chat_old",
						agent_id: "agent-1",
						title: "Old web",
						last_message_at: "2026-11-02T12:00:00.000Z",
					},
				]),
			);
		}
		if (url.includes("/api/conversations/?")) {
			expect(url).toContain("channel=opencode");
			expect(url).toContain("agent_id=agent-1");
			return new Response(
				JSON.stringify({
					conversations: [
						{
							id: "opencode:01today::agent-1",
							channel: "opencode",
							row_id: "01today::agent-1",
							agent_id: "agent-1",
							participant_name: "Today lead exam",
							last_message_at: "2026-12-11T04:54:00.000Z",
							message_count: 10,
						},
					],
				}),
			);
		}
		throw new Error(`unexpected url ${url}`);
	}) as CompletionsFetch;
	const result = await searchVirtuaiConversations("", "ws-ide", "proj-1", 50, env, fetchImpl);
	expect(result.prompts.map((p) => p.sessionId)).toEqual(["opencode:01today", "web_chat_old"]);
	expect(result.prompts[0]?.sessionTitle).toBe("Today lead exam");
	expect(result.availableScopes).toEqual(["chat", "workspace"]);
});

test("searchVirtuaiConversations de-duplicates identical sessionIds", () => {
	const merged = mergeHistoryPromptHits(
		[
			{
				text: "a",
				timestamp: 2,
				sessionId: "opencode:01a",
				cwd: "virtuai",
			},
			{
				text: "b",
				timestamp: 1,
				sessionId: "opencode:01a",
				cwd: "virtuai",
			},
			{
				text: "c",
				timestamp: 3,
				sessionId: "web_chat_1",
				cwd: "virtuai",
			},
		],
		10,
	);
	expect(merged.map((p) => p.sessionId)).toEqual(["web_chat_1", "opencode:01a"]);
});

test("searchVirtuaiConversations keeps web_chat when opencode list is forbidden", async () => {
	const fetchImpl = (async (url: string) => {
		if (url.includes("/api/web-chat/")) {
			return new Response(
				JSON.stringify([
					{
						id: 1,
						session_id: "web_chat_1",
						agent_id: "agent-1",
						title: "Web only",
						last_message_at: "2026-12-10T12:00:00.000Z",
					},
				]),
			);
		}
		return new Response("forbidden", { status: 403 });
	}) as CompletionsFetch;
	const result = await searchVirtuaiConversations("", "ws-ide", "proj-1", 50, env, fetchImpl);
	expect(result.prompts.map((p) => p.sessionId)).toEqual(["web_chat_1"]);
});

test("searchVirtuaiConversations chat scope keeps only the bound Completions conversation", async () => {
	bindVirtuaiConversation("ide-tab-1", "01bound");
	const fetchImpl = (async (url: string) => {
		if (url.includes("/api/web-chat/")) {
			return new Response(
				JSON.stringify([
					{
						id: 1,
						session_id: "web_other",
						agent_id: "agent-1",
						title: "web",
						last_message_at: "2026-11-02T12:00:00.000Z",
					},
				]),
			);
		}
		return new Response(
			JSON.stringify({
				conversations: [
					{
						id: "opencode:01bound::agent-1",
						channel: "opencode",
						row_id: "01bound::agent-1",
						participant_name: "Bound",
						last_message_at: "2026-12-11T12:00:00.000Z",
					},
					{
						id: "opencode:01other::agent-1",
						channel: "opencode",
						row_id: "01other::agent-1",
						participant_name: "other",
						last_message_at: "2026-12-11T11:00:00.000Z",
					},
				],
			}),
		);
	}) as CompletionsFetch;
	const result = await searchVirtuaiConversations("", "ws-ide", "proj-1", 50, env, fetchImpl, {
		kind: "chat",
		sessionId: "ide-tab-1",
	});
	expect(result.prompts.map((p) => p.sessionId)).toEqual(["opencode:01bound"]);
	clearVirtuaiConversationBindings();
});

test("bindFromHistorySession uses Completions session ULID for OpenCode", () => {
	const bound = bindFromHistorySession("ide-1", "opencode:01abc::agent-1", "agent-1");
	expect(bound).toBe("01abc");
	expect(virtuaiConversationFor("ide-1")).toBe("01abc");
	clearVirtuaiConversationBindings();
});

test("opencodeHubToPromptHit ignores non-opencode channels", () => {
	expect(
		opencodeHubToPromptHit(
			{
				id: "web_chat:1",
				channel: "web_chat",
				row_id: "1",
				participant_name: "x",
			},
			"agent-1",
			"ws",
			undefined,
		),
	).toBeNull();
});

test("searchVirtuaiConversations reports no-agent when console JWT lacks an agent", async () => {
	const result = await searchVirtuaiConversations(
		"",
		"ws-ide",
		undefined,
		50,
		{ ...env, VIRTUAI_AGENT_ID: "" },
		(async () => {
			throw new Error("must not fetch");
		}) as CompletionsFetch,
	);
	expect(result).toMatchObject({
		prompts: [],
		emptyReason: "no-agent",
		availableScopes: ["chat", "workspace"],
	});
});

test("searchVirtuaiConversations empty agent list uses no-conversations, not no-matches", async () => {
	const fetchImpl = (async (url: string) => {
		if (url.includes("/api/web-chat/")) return new Response(JSON.stringify([]));
		return new Response(JSON.stringify({ conversations: [] }));
	}) as CompletionsFetch;
	const result = await searchVirtuaiConversations("", "ws-ide", "proj-1", 50, env, fetchImpl);
	expect(result.emptyReason).toBe("no-conversations");
});

test("messagesToTranscript keeps user and assistant turns", () => {
	expect(
		messagesToTranscript([
			{
				id: 1,
				message_type: "user",
				content: "hi",
				timestamp: "2026-11-02T12:00:00.000Z",
			},
			{
				id: 2,
				message_type: "assistant",
				content: "hello",
				timestamp: "2026-11-02T12:00:01.000Z",
			},
		]),
	).toEqual([
		{
			role: "user",
			content: [{ type: "text", text: "hi" }],
			timestamp: Date.parse("2026-11-02T12:00:00.000Z"),
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "hello" }],
			timestamp: Date.parse("2026-11-02T12:00:01.000Z"),
			stopReason: "stop",
		},
	]);
});

test("conversationToPromptHit falls back when the title is empty", () => {
	expect(
		conversationToPromptHit({ id: 1, session_id: "s", agent_id: "a", title: null }, "w", undefined)
			.text,
	).toBe("Conversation");
});

test("clearVirtuaiConversationBindings drops Completions continuity for agent switch", () => {
	bindVirtuaiConversation("ide-chat-1", "virtuai-conv-9");
	expect(virtuaiConversationFor("ide-chat-1")).toBe("virtuai-conv-9");
	clearVirtuaiConversationBindings();
	expect(virtuaiConversationFor("ide-chat-1")).toBeUndefined();
});
