/**
 * VirtuAI owns the first window and the admin window.
 * VirtuAI's own shell stays the desktop after the person signs in.
 *
 * The session lives in that window's localStorage. Signalling readiness by
 * navigating to another scheme unloads the page and drops the token, so the
 * console stays up and later requests have nothing to send.
 */

const SESSION_HASH = "virtuai-session";

/** Origins the Settings control may select (alpha: no free-form tenant URL). */
export const VIRTUAI_SERVER_CHOICES = [
	"https://dev.imvirtuai.com",
	"https://app.imvirtuai.com",
	"http://127.0.0.1:8000",
	"http://localhost:8000",
	"http://127.0.0.1:8123",
	"http://localhost:8123",
] as const;

export type VirtuaiServerChoice = (typeof VIRTUAI_SERVER_CHOICES)[number];

export function virtuaiOrigin(value: string | undefined | null): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	try {
		const url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		return url.origin;
	} catch {
		return null;
	}
}

export function isAllowedVirtuaiServer(value: string | undefined | null): string | null {
	const origin = virtuaiOrigin(value);
	if (!origin) return null;
	return (VIRTUAI_SERVER_CHOICES as readonly string[]).includes(origin) ? origin : null;
}

/** Dev/canary/nightly dogfood against dev; release builds hit prod. */
export function defaultVirtuaiServerForChannel(channel: string): string {
	const normalized = channel.trim().toLowerCase();
	if (normalized === "dev" || normalized === "canary" || normalized === "nightly") {
		return "https://dev.imvirtuai.com";
	}
	return "https://app.imvirtuai.com";
}

export function readVirtuaiServer(input: {
	env: string | undefined;
	files: readonly string[];
	readFile: (path: string) => string | null;
	channelDefault?: string | undefined;
}): string | null {
	const fromEnv = virtuaiOrigin(input.env);
	if (fromEnv) return fromEnv;
	for (const path of input.files) {
		const text = input.readFile(path);
		if (!text) continue;
		try {
			const data = JSON.parse(text) as { server?: unknown; server_url?: unknown };
			const origin = isAllowedVirtuaiServer(
				typeof data.server === "string"
					? data.server
					: typeof data.server_url === "string"
						? data.server_url
						: undefined,
			);
			if (origin) return origin;
		} catch {}
	}
	const baked = input.channelDefault?.trim();
	return baked ? virtuaiOrigin(baked) : null;
}

export interface VirtuaiLocalConfig {
	server?: string;
	agent_id?: string;
	/** VirtuAI SaaS tenant id (numeric), last settled in the IDE. */
	workspace_id?: string;
	workspace_slug?: string;
}

function readVirtuaiLocalConfig(
	path: string,
	readFile: (path: string) => string | null,
): VirtuaiLocalConfig {
	const text = readFile(path);
	if (!text) return {};
	try {
		const data = JSON.parse(text) as Record<string, unknown>;
		if (typeof data !== "object" || data === null || Array.isArray(data)) return {};
		const server =
			typeof data.server === "string"
				? data.server
				: typeof data.server_url === "string"
					? data.server_url
					: undefined;
		const agent_id = typeof data.agent_id === "string" ? data.agent_id.trim() : undefined;
		const workspace_id =
			typeof data.workspace_id === "string"
				? data.workspace_id.trim()
				: typeof data.workspace_id === "number" && Number.isFinite(data.workspace_id)
					? String(data.workspace_id)
					: undefined;
		const workspace_slug =
			typeof data.workspace_slug === "string" ? data.workspace_slug.trim() : undefined;
		const out: VirtuaiLocalConfig = {};
		if (server) out.server = server;
		if (agent_id) out.agent_id = agent_id;
		if (workspace_id) out.workspace_id = workspace_id;
		if (workspace_slug) out.workspace_slug = workspace_slug;
		return out;
	} catch {
		return {};
	}
}

function writeVirtuaiLocalConfig(
	path: string,
	patch: VirtuaiLocalConfig,
	readFile: (path: string) => string | null,
	writeFile: (path: string, contents: string) => void,
): VirtuaiLocalConfig {
	const current = readVirtuaiLocalConfig(path, readFile);
	const next: VirtuaiLocalConfig = { ...current, ...patch };
	if (patch.server === undefined && current.server) next.server = current.server;
	if (patch.agent_id === undefined && current.agent_id) next.agent_id = current.agent_id;
	if (patch.workspace_id === undefined && current.workspace_id) {
		next.workspace_id = current.workspace_id;
	}
	if (patch.workspace_slug === undefined && current.workspace_slug) {
		next.workspace_slug = current.workspace_slug;
	}
	const body: Record<string, string> = {};
	if (next.server) body.server = next.server;
	if (next.agent_id) body.agent_id = next.agent_id;
	if (next.workspace_id) body.workspace_id = next.workspace_id;
	if (next.workspace_slug) body.workspace_slug = next.workspace_slug;
	writeFile(path, `${JSON.stringify(body, null, 2)}\n`);
	return next;
}

export function writeVirtuaiServerOverride(
	path: string,
	origin: string,
	writeFile: (path: string, contents: string) => void,
	readFile: (path: string) => string | null = () => null,
): string | null {
	const allowed = isAllowedVirtuaiServer(origin);
	if (!allowed) return null;
	writeVirtuaiLocalConfig(path, { server: allowed }, readFile, writeFile);
	return allowed;
}

/** Last Completions agent chosen in the IDE; empty / missing means none saved. */
export function readVirtuaiSavedAgentId(
	path: string,
	readFile: (path: string) => string | null,
): string | null {
	const id = readVirtuaiLocalConfig(path, readFile).agent_id?.trim() ?? "";
	return id || null;
}

export function writeVirtuaiSavedAgentId(
	path: string,
	agentId: string,
	readFile: (path: string) => string | null,
	writeFile: (path: string, contents: string) => void,
): string | null {
	const id = agentId.trim();
	if (!id || id.length > 200) return null;
	writeVirtuaiLocalConfig(path, { agent_id: id }, readFile, writeFile);
	return id;
}

export function readVirtuaiSavedWorkspace(
	path: string,
	readFile: (path: string) => string | null,
): { workspaceId: number; workspaceSlug: string } | null {
	const cfg = readVirtuaiLocalConfig(path, readFile);
	const workspaceId = Number(cfg.workspace_id ?? "");
	const workspaceSlug = cfg.workspace_slug?.trim() ?? "";
	if (!Number.isFinite(workspaceId) || workspaceId <= 0 || !workspaceSlug) return null;
	return { workspaceId, workspaceSlug };
}

export function writeVirtuaiSavedWorkspace(
	path: string,
	workspace: { workspaceId: number; workspaceSlug: string },
	readFile: (path: string) => string | null,
	writeFile: (path: string, contents: string) => void,
): boolean {
	const workspaceId = Number(workspace.workspaceId);
	const workspaceSlug = workspace.workspaceSlug.trim();
	if (!Number.isFinite(workspaceId) || workspaceId <= 0 || !workspaceSlug) return false;
	if (workspaceSlug.length > 200) return false;
	writeVirtuaiLocalConfig(
		path,
		{ workspace_id: String(workspaceId), workspace_slug: workspaceSlug },
		readFile,
		writeFile,
	);
	return true;
}

export interface VirtuaiWorkspaceChoice {
	id: number;
	name: string;
	slug: string;
	role?: string;
}

/** Memberships from `GET /api/auth/me` — client-chosen SaaS tenant list. */
export async function fetchVirtuaiWorkspaces(
	origin: string,
	token: string,
	fetchImpl: typeof fetch = fetch,
): Promise<VirtuaiWorkspaceChoice[]> {
	const response = await fetchImpl(`${origin.replace(/\/$/, "")}/api/auth/me`, {
		headers: {
			Authorization: `Bearer ${token}`,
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
	return virtuaiWorkspacesFromMe(body);
}

export function virtuaiWorkspacesFromMe(body: unknown): VirtuaiWorkspaceChoice[] {
	if (typeof body !== "object" || body === null) return [];
	const user =
		"user" in body && typeof body.user === "object" && body.user !== null ? body.user : body;
	if (typeof user !== "object" || user === null) return [];
	const list = "workspaces" in user && Array.isArray(user.workspaces) ? user.workspaces : [];
	const out: VirtuaiWorkspaceChoice[] = [];
	for (const row of list) {
		if (typeof row !== "object" || row === null) continue;
		const id = "id" in row && typeof row.id === "number" ? row.id : NaN;
		const name = "name" in row && typeof row.name === "string" ? row.name.trim() : "";
		const slug = "slug" in row && typeof row.slug === "string" ? row.slug.trim() : "";
		const role = "role" in row && typeof row.role === "string" ? row.role : undefined;
		if (!Number.isFinite(id) || id <= 0 || !slug) continue;
		out.push({ id, name: name || slug, slug, ...(role ? { role } : {}) });
	}
	return out;
}

/**
 * Keep the Chat webview's `current-workspace` aligned with the host SaaS binding.
 * External browsers are a separate localStorage — they need a server preference to sync.
 */
export function virtuaiChatWorkspaceScript(workspace: VirtuaiWorkspaceChoice): string {
	return `(() => {
	try {
		const ws = ${JSON.stringify({
			id: workspace.id,
			name: workspace.name,
			slug: workspace.slug,
			...(workspace.role ? { role: workspace.role } : {}),
		})};
		localStorage.setItem("current-workspace", JSON.stringify(ws));
		const path = "/chat/w/" + encodeURIComponent(ws.slug);
		if (!location.pathname.startsWith(path)) location.assign(path);
	} catch {}
})();`;
}

export function clearVirtuaiAccount(env: Record<string, string | undefined>): void {
	delete env.VIRTUAI_TOKEN;
	delete env.VIRTUAI_CLI_TOKEN;
	delete env.VIRTUAI_AGENT_ID;
	delete env.VIRTUAI_WORKSPACE_ID;
	delete env.VIRTUAI_LLM_MODEL;
}

export function virtuaiAuthUrl(origin: string): string {
	return `${origin}/`;
}

export function virtuaiAdminUrl(origin: string): string {
	return `${origin}/settings`;
}

export function virtuaiSkillsUrl(origin: string): string {
	return `${origin}/skills`;
}

export function virtuaiMcpUrl(origin: string): string {
	return `${origin}/mcp-servers`;
}

export function virtuaiAgentsUrl(origin: string): string {
	return `${origin}/agents`;
}

/** Host-message type from the Chat webview Dev toggle (no preload RPC there). */
export const VIRTUAI_SHELL_TYPE = "virtuai-shell";

/**
 * Injected into the console/chat BrowserWindow so web chat sees
 * `window.__VIRTUAI_DESKTOP__` and can switch to ThinkRail Dev locally.
 */
export function virtuaiDesktopBridgeScript(input: { version: string; platform: string }): string {
	return `(() => {
	const send = window.__electrobunSendToHost;
	const bridge = {
		version: ${JSON.stringify(input.version)},
		platform: ${JSON.stringify(input.platform)},
		switchToDev: () => {
			if (typeof send === "function") send({ type: ${JSON.stringify(VIRTUAI_SHELL_TYPE)}, mode: "dev" });
		},
		switchToChat: () => {
			if (typeof send === "function") send({ type: ${JSON.stringify(VIRTUAI_SHELL_TYPE)}, mode: "chat" });
		},
		/** OpenCode / Completions history from the Chat sidebar → Dev bind. */
		resumeCompletionsConversation: (sessionId) => {
			const id = typeof sessionId === "string" ? sessionId.trim() : "";
			if (!id || typeof send !== "function") return;
			send({ type: ${JSON.stringify(VIRTUAI_SHELL_TYPE)}, mode: "dev", completionsSession: id });
		},
	};
	try {
		Object.defineProperty(window, "__VIRTUAI_DESKTOP__", {
			value: Object.freeze(bridge),
			writable: false,
			configurable: true,
			enumerable: false,
		});
	} catch {
		window.__VIRTUAI_DESKTOP__ = Object.freeze(bridge);
	}
})();`;
}

export function isVirtuaiShellMessage(
	detail: unknown,
): { mode: "chat" | "dev"; completionsSession?: string } | null {
	if (typeof detail !== "object" || detail === null) return null;
	if (!("type" in detail) || detail.type !== VIRTUAI_SHELL_TYPE) return null;
	const mode = "mode" in detail && typeof detail.mode === "string" ? detail.mode : "";
	if (mode !== "chat" && mode !== "dev") return null;
	const raw =
		"completionsSession" in detail && typeof detail.completionsSession === "string"
			? detail.completionsSession.trim()
			: "";
	return raw ? { mode, completionsSession: raw } : { mode };
}

export const VIRTUAI_CREDENTIALS_TYPE = "virtuai-credentials";

export const VIRTUAI_CREDENTIALS_SCRIPT = `(() => {
	const send = window.__electrobunSendToHost;
	if (typeof send !== "function") return;
	let workspace = null;
	try { workspace = JSON.parse(localStorage.getItem("current-workspace") || "null"); } catch {}
	const token = localStorage.getItem("auth-token") || "";
	const workspaceId = workspace && typeof workspace.id === "number" ? workspace.id : null;
	const workspaceSlug = workspace && typeof workspace.slug === "string" ? workspace.slug : "";
	if (!token || workspaceId === null) return;
	send({ type: ${JSON.stringify(VIRTUAI_CREDENTIALS_TYPE)}, token, workspaceId, workspaceSlug });
})();`;

export interface VirtuaiCredentials {
	token: string;
	workspaceId: number;
	workspaceSlug: string;
}

export interface VirtuaiAgentChoice {
	id: string;
	name: string;
}

export function parseVirtuaiCredentials(detail: unknown): VirtuaiCredentials | null {
	if (typeof detail !== "object" || detail === null) return null;
	if (!("type" in detail) || detail.type !== VIRTUAI_CREDENTIALS_TYPE) return null;
	const token = "token" in detail && typeof detail.token === "string" ? detail.token.trim() : "";
	const workspaceId =
		"workspaceId" in detail && typeof detail.workspaceId === "number" ? detail.workspaceId : null;
	const workspaceSlug =
		"workspaceSlug" in detail && typeof detail.workspaceSlug === "string"
			? detail.workspaceSlug
			: "";
	if (!token || workspaceId === null) return null;
	return { token, workspaceId, workspaceSlug };
}

export function virtuaiAgentsFromPayload(body: unknown): VirtuaiAgentChoice[] {
	if (typeof body !== "object" || body === null) return [];
	const listed = "agents" in body ? body.agents : body;
	if (!Array.isArray(listed)) return [];
	const choices: VirtuaiAgentChoice[] = [];
	for (const item of listed) {
		if (typeof item !== "object" || item === null) continue;
		const id =
			"agent_id" in item && typeof item.agent_id === "string"
				? item.agent_id
				: "id" in item && typeof item.id === "string"
					? item.id
					: "";
		if (!id || id.startsWith("agent-browser-") || id.startsWith("agent-builder-")) continue;
		const name = "name" in item && typeof item.name === "string" && item.name ? item.name : id;
		choices.push({ id, name });
	}
	return choices;
}

export function applyVirtuaiAccount(
	env: Record<string, string | undefined>,
	credentials: VirtuaiCredentials,
	agents: readonly VirtuaiAgentChoice[],
	cliToken?: string | null,
	server?: string | null,
): void {
	const origin = server?.trim();
	if (origin) env.VIRTUAI_SERVER = origin.replace(/\/$/, "");
	env.VIRTUAI_TOKEN = credentials.token;
	env.VIRTUAI_WORKSPACE_ID = String(credentials.workspaceId);
	const current = env.VIRTUAI_AGENT_ID ?? "";
	const stillListed = agents.some((agent) => agent.id === current);
	const next = stillListed ? current : (agents[0]?.id ?? "");
	if (next) env.VIRTUAI_AGENT_ID = next;
	else delete env.VIRTUAI_AGENT_ID;
	const cli = cliToken?.trim() ?? "";
	if (cli) env.VIRTUAI_CLI_TOKEN = cli;
	else delete env.VIRTUAI_CLI_TOKEN;
}

/** Mint a user-scoped CLI login token for Completions and skills sync. */
export async function mintVirtuaiCliToken(
	origin: string,
	credentials: VirtuaiCredentials,
	fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
	const response = await fetchImpl(`${origin}/api/cli/user-token`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${credentials.token}`,
			"Workspace-ID": String(credentials.workspaceId),
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ workspace_id: credentials.workspaceId }),
	});
	if (!response.ok) return null;
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return null;
	}
	if (typeof body !== "object" || body === null) return null;
	const token = "token" in body && typeof body.token === "string" ? body.token.trim() : "";
	return token || null;
}

export async function fetchVirtuaiAgents(
	origin: string,
	credentials: VirtuaiCredentials,
	fetchImpl: typeof fetch = fetch,
): Promise<VirtuaiAgentChoice[]> {
	const headers = {
		Authorization: `Bearer ${credentials.token}`,
		"Workspace-ID": String(credentials.workspaceId),
	};
	if (credentials.workspaceSlug) {
		const chat = await fetchImpl(
			`${origin}/api/web-chat/workspaces/${encodeURIComponent(credentials.workspaceSlug)}/agents`,
			{ headers },
		);
		if (chat.ok) {
			const choices = virtuaiAgentsFromPayload(await chat.json());
			if (choices.length > 0) return choices;
		}
	}
	const workspace = await fetchImpl(`${origin}/api/agents/workspace`, { headers });
	if (!workspace.ok) return [];
	return virtuaiAgentsFromPayload(await workspace.json());
}

export interface VirtuaiLlmChoice {
	id: string;
	label: string;
	provider: string;
}

/** Parse `GET /v1/models` once for agent ids and optional `llm_models`. */
async function fetchCompletionsModelsPayload(
	origin: string,
	cliToken: string,
	fetchImpl: typeof fetch = fetch,
): Promise<{ agentIds: string[]; llmModels: VirtuaiLlmChoice[] }> {
	const empty = { agentIds: [] as string[], llmModels: [] as VirtuaiLlmChoice[] };
	const response = await fetchImpl(`${origin.replace(/\/$/, "")}/v1/models`, {
		headers: {
			Authorization: `Bearer ${cliToken}`,
			Accept: "application/json",
		},
	});
	if (!response.ok) return empty;
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return empty;
	}
	if (typeof body !== "object" || body === null) return empty;
	const data = "data" in body ? body.data : null;
	const agentIds: string[] = [];
	if (Array.isArray(data)) {
		for (const item of data) {
			if (typeof item !== "object" || item === null) continue;
			const id = "id" in item && typeof item.id === "string" ? item.id.trim() : "";
			if (id) agentIds.push(id);
		}
	}
	const llmModels: VirtuaiLlmChoice[] = [];
	const rawLlms = "llm_models" in body ? body.llm_models : null;
	if (Array.isArray(rawLlms)) {
		for (const item of rawLlms) {
			if (typeof item !== "object" || item === null) continue;
			const id = "id" in item && typeof item.id === "string" ? item.id.trim() : "";
			if (!id) continue;
			const label =
				"label" in item && typeof item.label === "string" && item.label.trim()
					? item.label.trim()
					: id;
			const provider =
				"provider" in item && typeof item.provider === "string" && item.provider.trim()
					? item.provider.trim()
					: "";
			llmModels.push({ id, label, provider });
		}
	}
	return { agentIds, llmModels };
}

/** Ids Completions accepts (`GET /v1/models`). Empty when the call fails. */
export async function fetchCompletionsAgentIds(
	origin: string,
	cliToken: string,
	fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
	const { agentIds } = await fetchCompletionsModelsPayload(origin, cliToken, fetchImpl);
	return agentIds;
}

/** Workspace allowlisted LLMs from Completions (`llm_models` on `GET /v1/models`). */
export async function fetchCompletionsLlmModels(
	origin: string,
	cliToken: string,
	fetchImpl: typeof fetch = fetch,
): Promise<VirtuaiLlmChoice[]> {
	const { llmModels } = await fetchCompletionsModelsPayload(origin, cliToken, fetchImpl);
	return llmModels;
}

/** Same admin/superuser rule as VirtuAI `auth.model_switch.role_may_switch_model`. */
export function roleMaySwitchModel(role: string | null | undefined): boolean {
	return role === "admin" || role === "superuser";
}

/**
 * Workspace role for the console JWT (from `GET /api/auth/me`). Superusers
 * without a membership still switch models.
 */
export async function fetchWorkspaceRoleForModelSwitch(
	origin: string,
	token: string,
	workspaceId: number,
	fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
	const response = await fetchImpl(`${origin.replace(/\/$/, "")}/api/auth/me`, {
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/json",
			"Workspace-ID": String(workspaceId),
		},
	});
	if (!response.ok) return null;
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return null;
	}
	if (typeof body !== "object" || body === null) return null;
	if ("is_superuser" in body && body.is_superuser === true) return "superuser";
	const workspaces = "workspaces" in body ? body.workspaces : null;
	if (!Array.isArray(workspaces)) return null;
	for (const ws of workspaces) {
		if (typeof ws !== "object" || ws === null) continue;
		const id = "id" in ws && typeof ws.id === "number" ? ws.id : null;
		if (id !== workspaceId) continue;
		const role = "role" in ws && typeof ws.role === "string" ? ws.role : null;
		return role;
	}
	return null;
}

/**
 * Prefer agents Completions will accept. Falls back to the console list when
 * `/v1/models` is empty or unreachable so the picker is never blanked by a
 * transient Completions outage.
 */
export function preferCompletionsAgents(
	agents: readonly VirtuaiAgentChoice[],
	completionsIds: readonly string[],
): VirtuaiAgentChoice[] {
	if (completionsIds.length === 0) return [...agents];
	const allowed = new Set(completionsIds);
	const filtered = agents.filter((agent) => allowed.has(agent.id));
	if (filtered.length > 0) return filtered;
	return completionsIds.map((id) => ({ id, name: id }));
}

/** Drop the console JWT so Sign in waits for a fresh login, not a stale localStorage hit. */
export const VIRTUAI_CLEAR_SESSION_SCRIPT = `(() => {
	try {
		localStorage.removeItem("auth-token");
		localStorage.removeItem("current-workspace");
		window.__virtuaiAuthWatch = false;
	} catch {}
})();`;

export const VIRTUAI_AUTH_WATCH = `(() => {
	if (window.__virtuaiAuthWatch) return;
	window.__virtuaiAuthWatch = true;
	const tick = () => {
		try {
			if (!localStorage.getItem("auth-token")) return;
			if (!localStorage.getItem("current-workspace")) return;
			if (location.hash !== ${JSON.stringify(`#${SESSION_HASH}`)}) {
				location.hash = ${JSON.stringify(SESSION_HASH)};
			}
			const send = window.__electrobunSendToHost;
			if (typeof send === "function") send({ type: ${JSON.stringify(SESSION_HASH)} });
		} catch {}
	};
	tick();
	setInterval(tick, 500);
})();`;

function detailUrl(detail: unknown): string | null {
	if (typeof detail === "string") {
		const trimmed = detail.trim();
		if (trimmed.startsWith("{")) {
			try {
				return detailUrl(JSON.parse(trimmed));
			} catch {
				return null;
			}
		}
		return trimmed;
	}
	if (
		typeof detail === "object" &&
		detail !== null &&
		"url" in detail &&
		typeof detail.url === "string"
	) {
		return detail.url;
	}
	return null;
}

export function isVirtuaiSession(detail: unknown): boolean {
	if (
		typeof detail === "object" &&
		detail !== null &&
		"type" in detail &&
		detail.type === SESSION_HASH
	) {
		return true;
	}
	const raw = detailUrl(detail);
	if (!raw) return false;
	try {
		return new URL(raw).hash === `#${SESSION_HASH}`;
	} catch {
		return false;
	}
}

export interface VirtuaiAuthWindow {
	webview: {
		id: number;
		on(event: "dom-ready", listener: () => void): void;
		executeJavascript(script: string): void;
	};
	hide(): void;
	close(): void;
}

export function waitForVirtuaiLogin(input: {
	server: string;
	createWindow: (url: string) => VirtuaiAuthWindow;
	subscribe: (webviewId: number, listener: (detail: unknown) => void) => () => void;
}): Promise<VirtuaiAuthWindow> {
	const window = input.createWindow(virtuaiAuthUrl(input.server));
	return new Promise((resolve) => {
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			unsubscribe();
			window.hide();
			resolve(window);
		};
		const unsubscribe = input.subscribe(window.webview.id, (detail) => {
			if (isVirtuaiSession(detail)) finish();
		});
		window.webview.on("dom-ready", () => {
			window.webview.executeJavascript(VIRTUAI_AUTH_WATCH);
		});
	});
}

/** Wait until the console webview reports a VirtuAI session (existing or after Sign in). */
export function waitForVirtuaiSession(input: {
	webview: VirtuaiAuthWindow["webview"];
	subscribe: (webviewId: number, listener: (detail: unknown) => void) => () => void;
	/** Resolves without a session (user dismissed the window). */
	abort?: Promise<void>;
}): Promise<boolean> {
	return new Promise((resolve) => {
		let done = false;
		const finish = (ok: boolean) => {
			if (done) return;
			done = true;
			unsubscribe();
			abortWatch?.();
			resolve(ok);
		};
		const unsubscribe = input.subscribe(input.webview.id, (detail) => {
			if (isVirtuaiSession(detail)) finish(true);
		});
		const inject = () => input.webview.executeJavascript(VIRTUAI_AUTH_WATCH);
		inject();
		input.webview.on("dom-ready", inject);
		const abortWatch = input.abort
			? (() => {
					let cancelled = false;
					void input.abort?.then(() => {
						if (!cancelled) finish(false);
					});
					return () => {
						cancelled = true;
					};
				})()
			: null;
	});
}

/** Read console JWT + workspace from the session webview (or null on timeout). */
export function readVirtuaiCredentialsFromWebview(input: {
	webview: Pick<VirtuaiAuthWindow["webview"], "id" | "executeJavascript">;
	subscribe: (webviewId: number, listener: (detail: unknown) => void) => () => void;
	timeoutMs?: number;
}): Promise<VirtuaiCredentials | null> {
	const timeoutMs = input.timeoutMs ?? 4000;
	return new Promise((resolve) => {
		let stop = () => {};
		const timer = setTimeout(() => {
			stop();
			resolve(null);
		}, timeoutMs);
		stop = input.subscribe(input.webview.id, (detail) => {
			const parsed = parseVirtuaiCredentials(detail);
			if (!parsed) return;
			clearTimeout(timer);
			stop();
			resolve(parsed);
		});
		input.webview.executeJavascript(VIRTUAI_CREDENTIALS_SCRIPT);
	});
}

/**
 * Load agents + mint a CLI token, then write them into `env`.
 * Returns whether a CLI token was minted (Completions-ready).
 */
export async function settleVirtuaiSession(input: {
	origin: string;
	credentials: VirtuaiCredentials;
	env: Record<string, string | undefined>;
	fetchImpl?: typeof fetch;
}): Promise<{ agents: VirtuaiAgentChoice[]; cliToken: string | null; ok: boolean }> {
	const fetchImpl = input.fetchImpl ?? fetch;
	let agents: VirtuaiAgentChoice[] = [];
	try {
		agents = await fetchVirtuaiAgents(input.origin, input.credentials, fetchImpl);
	} catch {
		agents = [];
	}
	let cliToken: string | null = null;
	try {
		cliToken = await mintVirtuaiCliToken(input.origin, input.credentials, fetchImpl);
	} catch {
		cliToken = null;
	}
	if (cliToken) {
		try {
			const completionsIds = await fetchCompletionsAgentIds(input.origin, cliToken, fetchImpl);
			agents = preferCompletionsAgents(agents, completionsIds);
		} catch {
			// Console list stands when Completions is unreachable.
		}
	}
	applyVirtuaiAccount(input.env, input.credentials, agents, cliToken, input.origin);
	return { agents, cliToken, ok: Boolean(cliToken) };
}
