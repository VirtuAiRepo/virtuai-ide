import { expect, test } from "bun:test";
import {
	applyVirtuaiAccount,
	clearVirtuaiAccount,
	defaultVirtuaiServerForChannel,
	fetchVirtuaiAgents,
	isAllowedVirtuaiServer,
	isVirtuaiSession,
	isVirtuaiShellMessage,
	mintVirtuaiCliToken,
	parseVirtuaiCredentials,
	preferCompletionsAgents,
	readVirtuaiCredentialsFromWebview,
	readVirtuaiSavedAgentId,
	readVirtuaiSavedWorkspace,
	readVirtuaiServer,
	roleMaySwitchModel,
	settleVirtuaiSession,
	virtuaiAdminUrl,
	virtuaiAgentsFromPayload,
	virtuaiAgentsUrl,
	virtuaiAuthUrl,
	virtuaiChatWorkspaceScript,
	virtuaiDesktopBridgeScript,
	virtuaiMcpUrl,
	virtuaiOrigin,
	virtuaiSkillsUrl,
	virtuaiWorkspacesFromMe,
	waitForVirtuaiLogin,
	waitForVirtuaiSession,
	writeVirtuaiSavedAgentId,
	writeVirtuaiSavedWorkspace,
	writeVirtuaiServerOverride,
} from "./virtuaiGate";

test("a server url is an origin", () => {
	expect(virtuaiOrigin("https://dev.imvirtuai.com/dashboard")).toBe("https://dev.imvirtuai.com");
	expect(virtuaiOrigin("")).toBeNull();
});

test("channel defaults map dogfood to dev and release to app", () => {
	expect(defaultVirtuaiServerForChannel("dev")).toBe("https://dev.imvirtuai.com");
	expect(defaultVirtuaiServerForChannel("canary")).toBe("https://dev.imvirtuai.com");
	expect(defaultVirtuaiServerForChannel("nightly")).toBe("https://dev.imvirtuai.com");
	expect(defaultVirtuaiServerForChannel("stable")).toBe("https://app.imvirtuai.com");
	expect(defaultVirtuaiServerForChannel("release")).toBe("https://app.imvirtuai.com");
});

test("the server comes from the environment, then a saved file, then the channel", () => {
	const files = new Map<string, string>([
		["/saved.json", JSON.stringify({ server_url: "https://app.imvirtuai.com/" })],
		["/bad.json", JSON.stringify({ server_url: "https://evil.example" })],
	]);
	expect(
		readVirtuaiServer({
			env: "https://from-env.example/app",
			files: ["/saved.json"],
			readFile: (path) => files.get(path) ?? null,
		}),
	).toBe("https://from-env.example");
	expect(
		readVirtuaiServer({
			env: undefined,
			files: ["/missing.json", "/saved.json"],
			readFile: (path) => files.get(path) ?? null,
		}),
	).toBe("https://app.imvirtuai.com");
	expect(
		readVirtuaiServer({
			env: undefined,
			files: ["/bad.json"],
			readFile: (path) => files.get(path) ?? null,
			channelDefault: defaultVirtuaiServerForChannel("dev"),
		}),
	).toBe("https://dev.imvirtuai.com");
	expect(isAllowedVirtuaiServer("https://evil.example")).toBeNull();
});

test("a Settings override only persists an allowlisted origin", () => {
	const written = new Map<string, string>();
	expect(
		writeVirtuaiServerOverride(
			"/virtuai.json",
			"https://app.imvirtuai.com",
			(path, contents) => {
				written.set(path, contents);
			},
			(path) => written.get(path) ?? null,
		),
	).toBe("https://app.imvirtuai.com");
	expect(JSON.parse(written.get("/virtuai.json") ?? "{}")).toEqual({
		server: "https://app.imvirtuai.com",
	});
	expect(
		writeVirtuaiServerOverride("/virtuai.json", "https://evil.example", () => {
			throw new Error("must not write");
		}),
	).toBeNull();
});

test("the last Completions agent is saved and restored without dropping the server", () => {
	const written = new Map<string, string>();
	const read = (path: string) => written.get(path) ?? null;
	const write = (path: string, contents: string) => {
		written.set(path, contents);
	};
	writeVirtuaiServerOverride("/virtuai.json", "https://dev.imvirtuai.com", write, read);
	expect(writeVirtuaiSavedAgentId("/virtuai.json", "logic-auditor-1", read, write)).toBe(
		"logic-auditor-1",
	);
	expect(JSON.parse(written.get("/virtuai.json") ?? "{}")).toEqual({
		server: "https://dev.imvirtuai.com",
		agent_id: "logic-auditor-1",
	});
	expect(readVirtuaiSavedAgentId("/virtuai.json", read)).toBe("logic-auditor-1");
	writeVirtuaiServerOverride("/virtuai.json", "https://app.imvirtuai.com", write, read);
	expect(readVirtuaiSavedAgentId("/virtuai.json", read)).toBe("logic-auditor-1");
});

test("the last SaaS workspace is saved next to the agent without dropping either", () => {
	const written = new Map<string, string>();
	const read = (path: string) => written.get(path) ?? null;
	const write = (path: string, contents: string) => {
		written.set(path, contents);
	};
	writeVirtuaiServerOverride("/virtuai.json", "https://dev.imvirtuai.com", write, read);
	writeVirtuaiSavedAgentId("/virtuai.json", "agent-1", read, write);
	expect(
		writeVirtuaiSavedWorkspace(
			"/virtuai.json",
			{ workspaceId: 19, workspaceSlug: "cris" },
			read,
			write,
		),
	).toBe(true);
	expect(JSON.parse(written.get("/virtuai.json") ?? "{}")).toEqual({
		server: "https://dev.imvirtuai.com",
		agent_id: "agent-1",
		workspace_id: "19",
		workspace_slug: "cris",
	});
	expect(readVirtuaiSavedWorkspace("/virtuai.json", read)).toEqual({
		workspaceId: 19,
		workspaceSlug: "cris",
	});
});

test("virtuaiWorkspacesFromMe reads memberships from /api/auth/me", () => {
	expect(
		virtuaiWorkspacesFromMe({
			user: {
				workspaces: [
					{ id: 19, name: "Cris", slug: "cris", role: "admin" },
					{ id: 1, name: "Default", slug: "default" },
					{ id: 0, name: "bad", slug: "" },
				],
			},
		}),
	).toEqual([
		{ id: 19, name: "Cris", slug: "cris", role: "admin" },
		{ id: 1, name: "Default", slug: "default" },
	]);
});

test("virtuaiChatWorkspaceScript writes current-workspace for the Chat webview", () => {
	const script = virtuaiChatWorkspaceScript({
		id: 19,
		name: "Cris",
		slug: "cris",
		role: "admin",
	});
	expect(script).toContain("current-workspace");
	expect(script).toContain("/chat/w/");
	expect(script).toContain("cris");
});

test("auth is the server root and settings is the admin page", () => {
	expect(virtuaiAuthUrl("https://dev.imvirtuai.com")).toBe("https://dev.imvirtuai.com/");
	expect(virtuaiAdminUrl("https://dev.imvirtuai.com")).toBe("https://dev.imvirtuai.com/settings");
	expect(virtuaiSkillsUrl("https://dev.imvirtuai.com")).toBe("https://dev.imvirtuai.com/skills");
	expect(virtuaiAgentsUrl("https://dev.imvirtuai.com")).toBe("https://dev.imvirtuai.com/agents");
	expect(virtuaiMcpUrl("https://dev.imvirtuai.com")).toBe("https://dev.imvirtuai.com/mcp-servers");
});

test("the login window hides once VirtuAI has stored a session", async () => {
	let hidden = false;
	let closed = false;
	let script = "";
	let onReady: (() => void) | null = null;
	const pending = waitForVirtuaiLogin({
		server: "https://dev.imvirtuai.com",
		createWindow: (url) => {
			expect(url).toBe("https://dev.imvirtuai.com/");
			return {
				webview: {
					id: 4,
					on: (_event, listener) => {
						onReady = listener;
					},
					executeJavascript: (value) => {
						script = value;
					},
				},
				hide: () => {
					hidden = true;
				},
				close: () => {
					closed = true;
				},
			};
		},
		subscribe: (_id, listener) => {
			queueMicrotask(() => {
				onReady?.();
				listener("https://dev.imvirtuai.com/dashboard");
				listener({ url: "https://dev.imvirtuai.com/#virtuai-session" });
			});
			return () => {};
		},
	});
	const login = await pending;
	expect(hidden).toBe(true);
	expect(closed).toBe(false);
	login.close();
	expect(closed).toBe(true);
	expect(script).toContain("auth-token");
	expect(script).toContain("current-workspace");
	expect(script).not.toContain("location.replace");
	expect(isVirtuaiSession({ url: "https://dev.imvirtuai.com/#virtuai-session" })).toBe(true);
	expect(isVirtuaiSession({ type: "virtuai-session" })).toBe(true);
	expect(isVirtuaiSession("https://dev.imvirtuai.com/")).toBe(false);
});

test("a session message carries the token and the workspace", () => {
	expect(parseVirtuaiCredentials({ type: "virtuai-session" })).toBeNull();
	expect(
		parseVirtuaiCredentials({
			type: "virtuai-credentials",
			token: "jwt",
			workspaceId: 4,
			workspaceSlug: "default",
		}),
	).toEqual({ token: "jwt", workspaceId: 4, workspaceSlug: "default" });
});

test("the first listed agent becomes the chat agent", () => {
	const env: Record<string, string | undefined> = {};
	const agents = virtuaiAgentsFromPayload({
		agents: [{ agent_id: "agent-a", name: "Ada" }],
	});
	applyVirtuaiAccount(
		env,
		{ token: "jwt", workspaceId: 4, workspaceSlug: "default" },
		agents,
		"cli-secret",
		"https://dev.imvirtuai.com",
	);
	expect(env.VIRTUAI_AGENT_ID).toBe("agent-a");
	expect(env.VIRTUAI_WORKSPACE_ID).toBe("4");
	expect(env.VIRTUAI_TOKEN).toBe("jwt");
	expect(env.VIRTUAI_CLI_TOKEN).toBe("cli-secret");
	expect(env.VIRTUAI_SERVER).toBe("https://dev.imvirtuai.com");
	clearVirtuaiAccount(env);
	expect(env.VIRTUAI_TOKEN).toBeUndefined();
	expect(env.VIRTUAI_CLI_TOKEN).toBeUndefined();
});

test("a stale agent id is replaced when it leaves the Completions-eligible list", () => {
	const env: Record<string, string | undefined> = {
		VIRTUAI_AGENT_ID: "bom-specialist-gone",
	};
	applyVirtuaiAccount(
		env,
		{ token: "jwt", workspaceId: 4, workspaceSlug: "default" },
		[{ id: "agent-alive", name: "Alive" }],
		"cli-secret",
	);
	expect(env.VIRTUAI_AGENT_ID).toBe("agent-alive");
});

test("preferCompletionsAgents keeps console names when Completions lists the same ids", () => {
	expect(
		preferCompletionsAgents(
			[
				{ id: "stale", name: "Stale" },
				{ id: "alive", name: "Alive" },
			],
			["alive"],
		),
	).toEqual([{ id: "alive", name: "Alive" }]);
});

test("preferCompletionsAgents falls back to Completions ids when the console list is empty", () => {
	expect(preferCompletionsAgents([], ["boomi-companion-e7ebeff3", "other"])).toEqual([
		{ id: "boomi-companion-e7ebeff3", name: "boomi-companion-e7ebeff3" },
		{ id: "other", name: "other" },
	]);
});

test("roleMaySwitchModel matches VirtuAI admin/superuser gate", () => {
	expect(roleMaySwitchModel("admin")).toBe(true);
	expect(roleMaySwitchModel("superuser")).toBe(true);
	expect(roleMaySwitchModel("user")).toBe(false);
	expect(roleMaySwitchModel(null)).toBe(false);
});

test("clearVirtuaiAccount drops the LLM override", () => {
	const env: Record<string, string | undefined> = {
		VIRTUAI_TOKEN: "jwt",
		VIRTUAI_LLM_MODEL: "claude-sonnet-4-6",
		VIRTUAI_WORKSPACE_ID: "1",
	};
	clearVirtuaiAccount(env);
	expect(env.VIRTUAI_LLM_MODEL).toBeUndefined();
});

test("waitForVirtuaiSession resolves when the console reports a session", async () => {
	let script = "";
	const pending = waitForVirtuaiSession({
		webview: {
			id: 9,
			on: () => {},
			executeJavascript: (value) => {
				script = value;
			},
		},
		subscribe: (_id, listener) => {
			queueMicrotask(() => listener({ type: "virtuai-session" }));
			return () => {};
		},
	});
	await expect(pending).resolves.toBe(true);
	expect(script).toContain("auth-token");
});

test("waitForVirtuaiSession resolves false when aborted", async () => {
	let abort!: () => void;
	const abortPromise = new Promise<void>((resolve) => {
		abort = resolve;
	});
	const pending = waitForVirtuaiSession({
		webview: {
			id: 10,
			on: () => {},
			executeJavascript: () => {},
		},
		subscribe: () => () => {},
		abort: abortPromise,
	});
	queueMicrotask(() => abort());
	await expect(pending).resolves.toBe(false);
});

test("readVirtuaiCredentialsFromWebview returns the console JWT", async () => {
	const credentials = readVirtuaiCredentialsFromWebview({
		webview: {
			id: 11,
			executeJavascript: () => {},
		},
		subscribe: (_id, listener) => {
			queueMicrotask(() =>
				listener({
					type: "virtuai-credentials",
					token: "jwt",
					workspaceId: 4,
					workspaceSlug: "default",
				}),
			);
			return () => {};
		},
	});
	await expect(credentials).resolves.toEqual({
		token: "jwt",
		workspaceId: 4,
		workspaceSlug: "default",
	});
});

test("settleVirtuaiSession mints a CLI token and writes the env", async () => {
	const env: Record<string, string | undefined> = {};
	const fetchImpl = (async (url: string) => {
		if (String(url).includes("/api/cli/user-token")) {
			return new Response(JSON.stringify({ token: "cli-minted" }));
		}
		if (String(url).includes("/v1/models")) {
			return new Response(JSON.stringify({ data: [{ id: "agent-a" }] }));
		}
		return new Response(JSON.stringify({ agents: [{ agent_id: "agent-a", name: "Ada" }] }));
	}) as typeof fetch;
	const settled = await settleVirtuaiSession({
		origin: "https://virtuai.test",
		credentials: { token: "jwt", workspaceId: 4, workspaceSlug: "default" },
		env,
		fetchImpl,
	});
	expect(settled.ok).toBe(true);
	expect(settled.cliToken).toBe("cli-minted");
	expect(env.VIRTUAI_CLI_TOKEN).toBe("cli-minted");
	expect(env.VIRTUAI_AGENT_ID).toBe("agent-a");
});

test("mintVirtuaiCliToken posts the workspace with the console JWT", async () => {
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		expect(url).toBe("https://virtuai.test/api/cli/user-token");
		expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer jwt");
		expect(new Headers(init?.headers).get("Workspace-ID")).toBe("4");
		expect(JSON.parse(String(init?.body))).toEqual({ workspace_id: 4 });
		return new Response(JSON.stringify({ token: "cli-from-server" }));
	}) as typeof fetch;
	const token = await mintVirtuaiCliToken(
		"https://virtuai.test",
		{ token: "jwt", workspaceId: 4, workspaceSlug: "default" },
		fetchImpl,
	);
	expect(token).toBe("cli-from-server");
});

test("agents come from the web chat list", async () => {
	const fetchImpl = (async (url: string) => {
		expect(String(url)).toContain("/api/web-chat/workspaces/default/agents");
		return new Response(JSON.stringify({ agents: [{ agent_id: "agent-a", name: "Ada" }] }));
	}) as typeof fetch;
	const agents = await fetchVirtuaiAgents(
		"https://virtuai.test",
		{ token: "jwt", workspaceId: 4, workspaceSlug: "default" },
		fetchImpl,
	);
	expect(agents).toEqual([{ id: "agent-a", name: "Ada" }]);
});

test("built-in Browser and Agent Builder stay out of the switcher", () => {
	expect(
		virtuaiAgentsFromPayload({
			agents: [
				{ agent_id: "agent-browser-4", name: "Browser" },
				{ agent_id: "agent-builder-4", name: "Agent Builder" },
				{ agent_id: "agent-a", name: "Ada" },
			],
		}),
	).toEqual([{ id: "agent-a", name: "Ada" }]);
});

test("shell host messages and the chat bridge script", () => {
	expect(isVirtuaiShellMessage({ type: "virtuai-shell", mode: "dev" })).toEqual({ mode: "dev" });
	expect(isVirtuaiShellMessage({ type: "virtuai-shell", mode: "chat" })).toEqual({
		mode: "chat",
	});
	expect(
		isVirtuaiShellMessage({
			type: "virtuai-shell",
			mode: "dev",
			completionsSession: " 01abc ",
		}),
	).toEqual({ mode: "dev", completionsSession: "01abc" });
	expect(isVirtuaiShellMessage({ type: "other" })).toBeNull();
	const script = virtuaiDesktopBridgeScript({ version: "0.1.2", platform: "macos" });
	expect(script).toContain("__VIRTUAI_DESKTOP__");
	expect(script).toContain("switchToDev");
	expect(script).toContain("resumeCompletionsConversation");
	expect(script).toContain("0.1.2");
});
