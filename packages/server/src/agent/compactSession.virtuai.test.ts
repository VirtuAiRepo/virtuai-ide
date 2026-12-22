import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createFauxCore } from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	compactSession,
	createSession,
	disposeAllSessions,
	removeSession,
	setSessionManagerFactory,
	setSessionProjectResolver,
	setSessionPublisher,
	setSkillAdmissionResolver,
	toWireModel,
} from "./agentSessionManager";
import { configurePiRuntime } from "./piRuntime";
import { admissionContextFor } from "./skillAdmission";
import * as virtuaiTurn from "./virtuaiTurn";

const faux = createFauxCore({
	provider: "fauxa",
	api: "fauxa",
	models: [
		{
			id: "fauxa",
			name: "fauxa",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 4096,
		},
	],
	tokensPerSecond: 2000,
});

const tmpDirs: string[] = [];
function tmpCwd(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

let priorAgentDir: string | undefined;
let priorDataDir: string | undefined;
let priorOffline: string | undefined;

beforeAll(async () => {
	priorAgentDir = process.env.PI_CODING_AGENT_DIR;
	priorDataDir = process.env.THINKRAIL_DATA_DIR;
	priorOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = tmpCwd("trpi-compact-virtuai-agent-");
	process.env.THINKRAIL_DATA_DIR = tmpCwd("trpi-compact-virtuai-data-");
	process.env.PI_OFFLINE = "1";

	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerProvider("fauxa", {
		api: faux.api,
		baseUrl: "http://faux.local",
		apiKey: "faux",
		streamSimple: faux.streamSimple,
		models: [
			{
				id: "fauxa",
				name: "fauxa",
				reasoning: false,
				input: ["text" as const],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100_000,
				maxTokens: 4096,
				api: faux.api,
			},
		],
	});
	configurePiRuntime(runtime);
	setSessionManagerFactory(() => SessionManager.inMemory());
	setSessionProjectResolver((workspaceId) => `project-${workspaceId}`);
	setSkillAdmissionResolver(() => admissionContextFor({ piResourceTrust: "granted" }));
});

afterAll(() => {
	disposeAllSessions();
	setSkillAdmissionResolver(() => admissionContextFor(undefined));
	setSessionProjectResolver(() => null);
	setSessionManagerFactory((cwd) => SessionManager.create(cwd));
	configurePiRuntime(null);
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
	if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
	if (priorDataDir === undefined) delete process.env.THINKRAIL_DATA_DIR;
	else process.env.THINKRAIL_DATA_DIR = priorDataDir;
	if (priorOffline === undefined) delete process.env.PI_OFFLINE;
	else process.env.PI_OFFLINE = priorOffline;
});

afterEach(() => {
	disposeAllSessions();
});

test("compactSession under VirtuAI shows compacting until the Completions thread shrinks", async () => {
	const owns = spyOn(virtuaiTurn, "virtuaiOwnsChat").mockReturnValue(true);
	let releaseCompact = () => {};
	const compactGate = new Promise<void>((resolve) => {
		releaseCompact = resolve;
	});
	const compact = spyOn(virtuaiTurn, "compactVirtuaiSession").mockImplementation(async () => {
		await compactGate;
		return { message: "Conversation compacted" };
	});
	const events: Array<{ type: string; errorMessage?: string }> = [];
	setSessionPublisher(({ event }) => {
		events.push(event);
	});
	try {
		const session = await createSession({
			cwd: tmpCwd("trpi-compact-virtuai-"),
			workspaceId: "ws-compact-virtuai",
			model: toWireModel(faux.getModel()),
		});
		const pending = compactSession(session.sessionId, "keep filenames");
		const deadline = Date.now() + 2000;
		while (!events.some((event) => event.type === "compaction_start")) {
			if (Date.now() > deadline) throw new Error("compaction_start never published");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(events.some((event) => event.type === "compaction_end")).toBe(false);
		releaseCompact();
		await pending;
		expect(compact).toHaveBeenCalledTimes(1);
		expect(compact.mock.calls[0]?.[0]).toBe(session.sessionId);
		expect(compact.mock.calls[0]?.[1]).toEqual({ instructions: "keep filenames" });
		expect(events.map((event) => event.type)).toEqual(["compaction_start", "compaction_end"]);
		removeSession(session.sessionId);
	} finally {
		owns.mockRestore();
		compact.mockRestore();
		setSessionPublisher(() => {});
	}
});

test("compactSession under VirtuAI surfaces a Completions compact failure", async () => {
	const owns = spyOn(virtuaiTurn, "virtuaiOwnsChat").mockReturnValue(true);
	const compact = spyOn(virtuaiTurn, "compactVirtuaiSession").mockRejectedValue(
		new Error("checkpoint busy"),
	);
	const events: Array<{ type: string; errorMessage?: string }> = [];
	setSessionPublisher(({ event }) => {
		events.push(event);
	});
	try {
		const session = await createSession({
			cwd: tmpCwd("trpi-compact-virtuai-fail-"),
			workspaceId: "ws-compact-virtuai-fail",
			model: toWireModel(faux.getModel()),
		});
		await expect(compactSession(session.sessionId)).rejects.toThrow("checkpoint busy");
		expect(events.map((event) => event.type)).toEqual(["compaction_start", "compaction_end"]);
		expect(events[1]?.errorMessage).toBe("checkpoint busy");
		removeSession(session.sessionId);
	} finally {
		owns.mockRestore();
		compact.mockRestore();
		setSessionPublisher(() => {});
	}
});
