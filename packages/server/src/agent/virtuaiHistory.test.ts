import { expect, test } from "bun:test";
import {
	bindVirtuaiConversation,
	clearVirtuaiConversationBindings,
	conversationToPromptHit,
	messagesToTranscript,
	searchVirtuaiConversations,
	virtuaiConversationFor,
	virtuaiHistoryAccount,
} from "./virtuaiHistory";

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

test("searchVirtuaiConversations lists the agent conversations from the server", async () => {
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		expect(url).toContain("/api/web-chat/conversations/agent-1?");
		expect(url).toContain("q=auth");
		expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer jwt");
		expect(new Headers(init?.headers).get("Workspace-ID")).toBe("4");
		return new Response(
			JSON.stringify([
				{
					id: 9,
					session_id: "conv-1",
					agent_id: "agent-1",
					title: "Auth refresh",
					last_message_at: "2026-11-02T12:00:00.000Z",
				},
			]),
		);
	}) as typeof fetch;
	const result = await searchVirtuaiConversations("auth", "ws-ide", "proj-1", 50, env, fetchImpl);
	expect(result.prompts).toHaveLength(1);
	expect(result.prompts[0]).toMatchObject({
		sessionId: "conv-1",
		sessionTitle: "Auth refresh",
		cwd: "virtuai",
		workspaceId: "ws-ide",
		projectId: "proj-1",
	});
	expect(result.messages).toEqual([]);
	expect(result.availableScopes).toEqual(["chat", "workspace"]);
});

test("searchVirtuaiConversations chat scope keeps only the bound Completions conversation", async () => {
	bindVirtuaiConversation("ide-tab-1", "conv-bound");
	const fetchImpl = (async () =>
		new Response(
			JSON.stringify([
				{
					id: 1,
					session_id: "conv-bound",
					agent_id: "agent-1",
					title: "Bound",
					last_message_at: "2026-11-02T12:00:00.000Z",
				},
				{
					id: 2,
					session_id: "conv-other",
					agent_id: "agent-1",
					title: "other",
					last_message_at: "2026-11-02T11:00:00.000Z",
				},
			]),
		)) as typeof fetch;
	const result = await searchVirtuaiConversations(
		"",
		"ws-ide",
		"proj-1",
		50,
		env,
		fetchImpl,
		{ kind: "chat", sessionId: "ide-tab-1" },
	);
	expect(result.prompts.map((p) => p.sessionId)).toEqual(["conv-bound"]);
	clearVirtuaiConversationBindings();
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
		}) as typeof fetch,
	);
	expect(result).toMatchObject({
		prompts: [],
		emptyReason: "no-agent",
		availableScopes: ["chat", "workspace"],
	});
});

test("searchVirtuaiConversations empty agent list uses no-conversations, not no-matches", async () => {
	const fetchImpl = (async () => new Response(JSON.stringify([]))) as typeof fetch;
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
