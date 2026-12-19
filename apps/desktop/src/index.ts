import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { NativeCommand, NativeQuitHint, NativeWindowState } from "@thinkrail/contracts";
import { onVirtuaiRunnerWorkdir } from "@thinkrail/server/agent/virtuai-runner-bridge";
import { resolveShellEnv } from "@thinkrail/shared/shellEnv";
import { channel, posthogProjectKey, version } from "@thinkrail/shared/version";
import Electrobun, {
	ApplicationMenu,
	BrowserView,
	BrowserWindow,
	PATHS,
	Utils,
} from "electrobun/main";
import {
	installDesktopApplicationMenu,
	isNativeCommand,
	QUIT_SHORTCUT_ACTION,
	readMenuAction,
	readMenuLabels,
	SHOW_CHAT_ACTION,
	SHOW_DEV_ACTION,
} from "./applicationMenu";
import { attributionClaimOnFirstReadiness } from "./attributionReadiness";
import { desktopError, setDesktopErrorReporter } from "./errorReporting";
import { installExternalNavigation, windowNavigationRules } from "./externalNavigation";
import { createKeyStateReader } from "./keyState";
import {
	type DesktopDialogLabels,
	readDialogLabels,
	readNativeLabels,
	writeNativeLabels,
} from "./nativeLabels";
import { createPageZoomGestureHandler, nextPageZoom } from "./pageZoom";
import {
	injectInitialDesktopPreferences,
	readDesktopPreferenceRemove,
	readDesktopPreferenceWrite,
} from "./preferenceAdapter";
import { PreferenceStore } from "./preferenceStore";
import { createQuitShortcut } from "./quitShortcut";
import { createRepeatGate } from "./repeatGate";
import { RouteStore } from "./routeStore";
import type { DesktopRpc } from "./rpc";
import { ptyLibraryName, runtimeTarget } from "./runtimeTarget";
import type { DesktopServerRuntime } from "./serverRuntime";
import {
	handOffStartupSplash,
	openStartupSplash,
	type StartupSplash,
	splashMessage,
} from "./splash";
import {
	createTitleBarDoubleClickHandler,
	type TitleBarDoubleClickResult,
} from "./titleBarDoubleClick";
import {
	createElectrobunQuitCoordinator,
	createElectrobunUpdateController,
	readPendingInstallVersion,
} from "./updates";
import {
	applyVirtuaiAccount,
	clearVirtuaiAccount,
	defaultVirtuaiServerForChannel,
	fetchCompletionsAgentIds,
	fetchCompletionsLlmModels,
	fetchVirtuaiAgents,
	fetchVirtuaiWorkspaces,
	fetchWorkspaceRoleForModelSwitch,
	isVirtuaiShellMessage,
	preferCompletionsAgents,
	readVirtuaiCredentialsFromWebview,
	readVirtuaiSavedAgentId,
	readVirtuaiSavedWorkspace,
	readVirtuaiServer,
	roleMaySwitchModel,
	settleVirtuaiSession,
	VIRTUAI_CLEAR_SESSION_SCRIPT,
	VIRTUAI_SERVER_CHOICES,
	type VirtuaiAgentChoice,
	type VirtuaiAuthWindow,
	type VirtuaiLlmChoice,
	type VirtuaiWorkspaceChoice,
	virtuaiAdminUrl,
	virtuaiAgentsUrl,
	virtuaiAuthUrl,
	virtuaiChatWorkspaceScript,
	virtuaiDesktopBridgeScript,
	virtuaiMcpUrl,
	virtuaiSkillsUrl,
	waitForVirtuaiLogin,
	waitForVirtuaiSession,
	writeVirtuaiSavedAgentId,
	writeVirtuaiSavedWorkspace,
	writeVirtuaiServerOverride,
} from "./virtuaiGate";
import {
	chatUrlWithStickyAgent,
	parseVirtuaiOpenUrl,
	type VirtuaiOpenTarget,
	type VirtuaiShellMode,
	virtuaiChatUrl,
	workspaceSlugFromChatPath,
} from "./virtuaiOpen";
import { VirtuaiRunner } from "./virtuaiRunner";
import {
	desktopWindowChrome,
	injectInitialWindowChrome,
	installWindowChromeGeometry,
	installWindowChromePublisher,
	readNativeWindowState,
	sameNativeWindowState,
	windowChromeGeometry,
	windowChromePreloadSeed,
} from "./windowChrome";
import { loadWindowsFrameApi, restoreWindowsFrameControls } from "./windowsFrame";
import {
	desktopAppUserModelId,
	loadWindowsShellApi,
	stampTaskbarShortcuts,
	taskbarShortcutCandidates,
} from "./windowsTaskbarIdentity";
import {
	applyWindowsWindowIcon,
	loadWindowsIconApi,
	type WindowsHandle,
} from "./windowsWindowIcon";

type BeforeQuitEvent = ReturnType<typeof Electrobun.events.events.app.beforeQuit>;

const BACKEND_PROFILE_ID = "local";
const WINDOW_ID = "main";
const TITLE_BAR_PROBE_TARGETS: Record<string, string[]> = {
	"title-bar-double-click": ["topbar"],
	"title-bar-double-click-no-drag": ["topbar-actions", "topbar"],
};
function titleBarProbeScript(testIds: string[]): string {
	return `(() => {
	const ids = ${JSON.stringify(testIds)};
	const deadline = Date.now() + 15000;
	const fire = (element) =>
		element.dispatchEvent(
			new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0, detail: 2 }),
		);
	const poll = () => {
		const header = document.querySelector('[data-testid="topbar"]');
		const elements = ids.map((id) => document.querySelector('[data-testid="' + id + '"]'));
		if (
			header &&
			elements.every((element) => element) &&
			getComputedStyle(header).getPropertyValue("--electrobun-app-region").trim() === "drag"
		) {
			elements.forEach((element) => fire(element));
		} else if (Date.now() < deadline) {
			setTimeout(poll, 50);
		}
	};
	poll();
})();`;
}
function linkProbeScript(url: string, target: string): string {
	return `(() => {
	const link = document.createElement("a");
	link.href = ${JSON.stringify(url)};
	link.target = ${JSON.stringify(target)};
	link.rel = "noopener noreferrer";
	document.body.append(link);
	link.click();
	link.remove();
})();`;
}
const NAVIGATION_PROBE_SCRIPTS: Record<string, (url: string) => string> = {
	navigate: (url) => `window.location.assign(${JSON.stringify(url)});`,
	"navigate-link": (url) => linkProbeScript(url, ""),
	"navigate-blank-link": (url) => linkProbeScript(url, "_blank"),
	"navigate-window-open": (url) =>
		`window.open(${JSON.stringify(url)}, "_blank", "noopener,noreferrer");`,
	"navigate-srcdoc": (url) => `(() => {
	const frame = document.createElement("iframe");
	frame.setAttribute("sandbox", "");
	frame.addEventListener("load", () => {
		frame.srcdoc = ${JSON.stringify(`<img src="${url}-2">`)};
	}, { once: true });
	frame.srcdoc = ${JSON.stringify(`<img src="${url}-1">`)};
	document.body.append(frame);
})();`,
};
const WINDOW_CONTROLS_PROBE_TARGETS: Record<string, { testId: string; label: string }> = {
	"window-controls-maximize": { testId: "window-maximize", label: "Maximize" },
	"window-controls-restore": { testId: "window-maximize", label: "Restore" },
};
function windowControlsProbeScript(target: { testId: string; label: string }): string {
	return `(() => {
	const selector = ${JSON.stringify(`[data-testid="${target.testId}"][aria-label="${target.label}"]`)};
	const deadline = Date.now() + 15000;
	const poll = () => {
		const element = document.querySelector(selector);
		if (element) element.click();
		else if (Date.now() < deadline) setTimeout(poll, 50);
	};
	poll();
})();`;
}
let startupQuitCoordinator: ReturnType<typeof createElectrobunQuitCoordinator> | undefined;
let startupSplash: StartupSplash | undefined;

function setWindowsAppUserModelId(): void {
	if (process.platform !== "win32") return;
	try {
		loadWindowsShellApi().setProcessAppUserModelId(desktopAppUserModelId(channel));
	} catch (error) {
		desktopError("windows_app_id", "could not set the Windows AppUserModelID", error);
	}
}

function stampWindowsTaskbarShortcuts(): void {
	if (process.platform !== "win32") return;
	try {
		const appDir = dirname(PATHS.RESOURCES_FOLDER);
		const shell = loadWindowsShellApi();
		const candidates = taskbarShortcutCandidates(appDir, process.env.APPDATA);
		const { failures } = shell.withComApartment(() =>
			stampTaskbarShortcuts(
				candidates.paths,
				join(appDir, "bin", "launcher.exe"),
				desktopAppUserModelId(channel),
				shell.openShortcut,
			),
		);
		const [failure] = [...candidates.failures, ...failures];
		if (failure) {
			desktopError(
				"windows_app_id",
				"could not stamp a Windows shortcut's AppUserModelID",
				failure,
			);
		}
	} catch (error) {
		desktopError("windows_app_id", "could not stamp the Windows shortcuts' AppUserModelID", error);
	}
}

function setWindowsWindowIcon(window: { readonly ptr: WindowsHandle | null }): void {
	if (process.platform !== "win32" || !window.ptr) return;
	try {
		applyWindowsWindowIcon(
			window.ptr,
			join(PATHS.RESOURCES_FOLDER, "app.ico"),
			loadWindowsIconApi(),
		);
	} catch (error) {
		desktopError("windows_icon", "could not set the Windows window icon", error);
	}
}

function desktopUserData(): string {
	return process.env.THINKRAIL_DESKTOP_USER_DATA ?? Utils.paths.userData;
}

function nativeLabelsPath(): string {
	return join(desktopUserData(), "native-labels.json");
}

function writeReady(path: string, payload: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(payload));
}

async function start(): Promise<void> {
	setWindowsAppUserModelId();
	const savedLabels = readNativeLabels(nativeLabelsPath());
	let dialogLabels: DesktopDialogLabels = readDialogLabels(savedLabels);
	const applicationMenuInstalled = installDesktopApplicationMenu(
		ApplicationMenu,
		process.platform,
		readMenuLabels(savedLabels),
	);
	let menuTarget: {
		hintVisible(): boolean;
		showHint(hint: NativeQuitHint): void;
		command(command: NativeCommand): void;
	} | null = null;
	const readKeys = createKeyStateReader(process.platform);
	function every(callback: () => void, ms: number) {
		const timer = setInterval(callback, ms);
		return () => clearInterval(timer);
	}
	const quitShortcut = createQuitShortcut({
		readKeys,
		canShowHint: () => menuTarget?.hintVisible() ?? false,
		quit: () => {
			if (startupQuitCoordinator) void startupQuitCoordinator.quit();
			else Utils.quit();
		},
		onHint: (hint) => menuTarget?.showHint(hint),
		now: () => performance.now(),
		every,
	});
	const commandGate = createRepeatGate({ isKeyDown: () => readKeys()?.keyDown ?? null, every });
	/** Chat ↔ Dev shell; implementations assigned once windows exist. */
	const shell: {
		mode: VirtuaiShellMode;
		lastChatUrl: string | null;
		showChat: (url?: string | null) => void;
		showDev: () => void;
		applyOpen: (target: VirtuaiOpenTarget) => void;
	} = {
		mode: "dev",
		lastChatUrl: null,
		showChat: () => {},
		showDev: () => {},
		applyOpen: () => {},
	};
	ApplicationMenu.on("application-menu-clicked", (event) => {
		const action = readMenuAction(event);
		const target = menuTarget;
		if (action === "open-settings") {
			openVirtuaiAdmin();
			return;
		}
		if (action === SHOW_CHAT_ACTION) {
			shell.showChat();
			return;
		}
		if (action === SHOW_DEV_ACTION) {
			shell.showDev();
			return;
		}
		if (action === QUIT_SHORTCUT_ACTION) quitShortcut.press();
		else if (target && isNativeCommand(action)) commandGate(() => target.command(action));
	});
	const runtimeDir = join(PATHS.RESOURCES_FOLDER, "app", "runtime");
	process.env.BUN_PTY_LIB = join(
		runtimeDir,
		ptyLibraryName(runtimeTarget(process.platform, process.arch)),
	);
	const userData = desktopUserData();
	const pendingInstallVersion = readPendingInstallVersion(userData);
	const neutral = process.env.THINKRAIL_DESKTOP_E2E_HOST === "1";
	const updateController = await createElectrobunUpdateController({
		isPackaged: Electrobun.app.isPackaged,
		version,
		channel,
		platform: process.platform,
		arch: process.arch,
		userData,
		restartToUpdate: () => quitCoordinator.restartToUpdate(),
	});
	// Electrobun resolves and caches ../Resources from cwd; leave the bundle only after those reads.
	try {
		process.chdir(homedir());
	} catch (error) {
		desktopError("cwd", "could not leave the app bundle working directory", error);
	}
	const shellEnv = resolveShellEnv();
	const virtuaiConfigPath = join(userData, "virtuai.json");
	const channelDefaultServer = defaultVirtuaiServerForChannel(channel);
	const readUserDataFile = (path: string): string | null => {
		try {
			return readFileSync(path, "utf8");
		} catch {
			return null;
		}
	};
	const writeUserDataFile = (path: string, contents: string): void => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, contents, "utf8");
	};
	let virtuaiServer = readVirtuaiServer({
		env: process.env.VIRTUAI_SERVER,
		files: [
			virtuaiConfigPath,
			join(homedir(), "Library/Application Support/com.ucloudstore.virtuai.desktop/settings.json"),
		],
		readFile: readUserDataFile,
		channelDefault: channelDefaultServer,
	});
	if (virtuaiServer) process.env.VIRTUAI_SERVER = virtuaiServer;
	// Restore the last Completions agent before login heals against /v1/models.
	if (!process.env.VIRTUAI_AGENT_ID?.trim()) {
		const savedAgent = readVirtuaiSavedAgentId(virtuaiConfigPath, readUserDataFile);
		if (savedAgent) process.env.VIRTUAI_AGENT_ID = savedAgent;
	}
	const savedWorkspace = readVirtuaiSavedWorkspace(virtuaiConfigPath, readUserDataFile);
	if (savedWorkspace && !process.env.VIRTUAI_WORKSPACE_ID?.trim()) {
		process.env.VIRTUAI_WORKSPACE_ID = String(savedWorkspace.workspaceId);
	}
	let sessionWindow: BrowserWindow | null = null;
	let sessionHeld = false;
	let releaseSession = false;
	let virtuaiAgents: VirtuaiAgentChoice[] = [];
	let virtuaiWorkspaceSlug = savedWorkspace?.workspaceSlug ?? "";
	let workspaceSyncInFlight: Promise<void> | null = null;
	let reloginInFlight: Promise<{ ok: boolean }> | null = null;
	let dismissRelogin: (() => void) | null = null;
	const virtuaiRunner = new VirtuaiRunner({
		onEvent: (event) => {
			if (event.type === "state" || (event.type === "status" && event.state)) {
				console.error(
					`[desktop] virtuai run: ${event.type === "state" ? event.state : event.state}`,
				);
			}
		},
		onApproval: async (event) => {
			const detail = [event.reason, event.workdir].filter(Boolean).join("\n");
			try {
				const result = await Utils.showMessageBox({
					type: "question",
					title: "Allow command?",
					message: event.command,
					detail: detail || "The VirtuAI runner needs permission to run this command.",
					buttons: ["Allow once", "Deny"],
					defaultId: 1,
					cancelId: 1,
				});
				const index =
					typeof result === "number"
						? result
						: typeof result === "object" &&
								result &&
								"response" in result &&
								typeof (result as { response: unknown }).response === "number"
							? (result as { response: number }).response
							: 1;
				return { approved: index === 0, scope: "once" };
			} catch (error) {
				console.error("[desktop] runner approval dialog failed", error);
				return { approved: false };
			}
		},
	});
	const startVirtuaiRunner = (workdir: string) => {
		const server = process.env.VIRTUAI_SERVER?.trim();
		const cliToken = process.env.VIRTUAI_CLI_TOKEN?.trim() ?? "";
		if (!server || !workdir.trim()) return;
		virtuaiRunner.start(server, workdir.trim(), cliToken || null);
	};
	const desktopBridgeScript = virtuaiDesktopBridgeScript({
		version,
		platform:
			process.platform === "darwin"
				? "macos"
				: process.platform === "win32"
					? "windows"
					: process.platform === "linux"
						? "linux"
						: process.platform,
	});
	const onWebview = (webviewId: number, listener: (detail: unknown) => void) => {
		const name = `host-message-${webviewId}`;
		const wrapped = (event: { data?: { detail?: unknown } }) => listener(event.data?.detail);
		Electrobun.events.on(name, wrapped);
		return () => Electrobun.events.off(name, wrapped);
	};
	const injectChatBridge = () => {
		sessionWindow?.webview.executeJavascript(desktopBridgeScript);
	};
	/** Filled after Desktop RPC is ready — Chat sidebar OpenCode → Dev history. */
	let resumeVirtuaiHistory = (_sessionId: string) => {};
	const openVirtuaiPage = (url: string) => {
		if (!sessionWindow) return;
		sessionWindow.webview.loadURL(url);
		sessionWindow.show();
	};
	const openVirtuaiAdmin = () => {
		if (!virtuaiServer) return;
		openVirtuaiPage(virtuaiAdminUrl(virtuaiServer));
	};
	const openVirtuaiSkills = () => {
		if (!virtuaiServer) return;
		openVirtuaiPage(virtuaiSkillsUrl(virtuaiServer));
	};
	const openVirtuaiMcp = () => {
		if (!virtuaiServer) return;
		openVirtuaiPage(virtuaiMcpUrl(virtuaiServer));
	};
	const openVirtuaiAgents = () => {
		if (!virtuaiServer) return;
		openVirtuaiPage(virtuaiAgentsUrl(virtuaiServer));
	};
	if (virtuaiServer && !neutral && process.env.THINKRAIL_DESKTOP_HIDDEN !== "1") {
		await waitForVirtuaiLogin({
			server: virtuaiServer,
			createWindow: (url): VirtuaiAuthWindow => {
				const window = new BrowserWindow({
					title: "VirtuAI",
					url,
					frame: { x: 120, y: 80, width: 1100, height: 760 },
				});
				// Assign before wrapping so sessionWindow stays BrowserWindow | null
				// (contextual VirtuaiAuthWindow typing would collapse later .webview to never).
				sessionWindow = window;
				window.webview.on("dom-ready", () => injectChatBridge());
				onWebview(window.webview.id, (detail) => {
					const shellMsg = isVirtuaiShellMessage(detail);
					if (shellMsg?.mode === "dev") {
						shell.showDev();
						const sessionId = shellMsg.completionsSession?.trim() ?? "";
						if (sessionId) queueMicrotask(() => resumeVirtuaiHistory(sessionId));
					} else if (shellMsg?.mode === "chat") shell.showChat();
				});
				window.on("will-close", (event) => {
					if (!sessionHeld || releaseSession) return;
					(event as { response?: { allow: boolean } }).response = { allow: false };
					dismissRelogin?.();
					shell.showDev();
				});
				const rememberChatUrl = (event: { data?: { detail?: unknown } }) => {
					const detail = event.data?.detail;
					const raw =
						typeof detail === "string"
							? detail
							: typeof detail === "object" &&
									detail !== null &&
									"url" in detail &&
									typeof (detail as { url: unknown }).url === "string"
								? (detail as { url: string }).url
								: "";
					if (!raw.startsWith("http")) return;
					try {
						const parsed = new URL(raw);
						const slug = workspaceSlugFromChatPath(parsed.pathname);
						if (!slug) return;
						shell.lastChatUrl = parsed.toString();
						// Chat AccountMenu only updates webview localStorage; keep Dev Completions
						// (VIRTUAI_WORKSPACE_ID + CLI token) on the same SaaS tenant.
						if (slug !== virtuaiWorkspaceSlug) {
							const run = async () => {
								const win = sessionWindow;
								if (!win || !virtuaiServer) return;
								const credentials = await readVirtuaiCredentialsFromWebview({
									webview: win.webview,
									subscribe: onWebview,
								});
								if (!credentials?.workspaceId) return;
								const nextSlug = credentials.workspaceSlug.trim() || slug;
								if (
									credentials.workspaceId === Number(process.env.VIRTUAI_WORKSPACE_ID) &&
									nextSlug === virtuaiWorkspaceSlug
								) {
									return;
								}
								const settled = await settleVirtuaiSession({
									origin: virtuaiServer,
									credentials: { ...credentials, workspaceSlug: nextSlug },
									env: process.env,
								});
								virtuaiAgents = settled.agents;
								virtuaiWorkspaceSlug = nextSlug;
								writeVirtuaiSavedWorkspace(
									virtuaiConfigPath,
									{ workspaceId: credentials.workspaceId, workspaceSlug: nextSlug },
									readUserDataFile,
									writeUserDataFile,
								);
								const settledAgent = process.env.VIRTUAI_AGENT_ID?.trim();
								if (settledAgent) {
									writeVirtuaiSavedAgentId(
										virtuaiConfigPath,
										settledAgent,
										readUserDataFile,
										writeUserDataFile,
									);
								}
								void import("@thinkrail/server/agent").then((agentApi) => {
									agentApi.clearVirtuaiConversationBindings();
								});
								console.error(
									`[desktop] VirtuAI workspace synced from Chat: ${nextSlug} (#${credentials.workspaceId})`,
								);
							};
							workspaceSyncInFlight = (workspaceSyncInFlight ?? Promise.resolve())
								.then(run)
								.catch((error) => {
									console.error("[desktop] VirtuAI workspace sync failed", error);
								});
						}
					} catch {
						// Ignore non-chat navigations.
					}
				};
				for (const name of [
					`did-navigate-${window.webview.id}`,
					`did-navigate-in-page-${window.webview.id}`,
					`did-commit-navigation-${window.webview.id}`,
				] as const) {
					Electrobun.events.on(name, rememberChatUrl);
				}
				return {
					webview: window.webview,
					hide: () => window.hide(),
					close: () => window.close(),
				};
			},
			subscribe: (webviewId, listener) => {
				const names = [`did-navigate-in-page-${webviewId}`, `host-message-${webviewId}`];
				const wrapped = (event: { data?: { detail?: unknown } }) => listener(event.data?.detail);
				for (const name of names) Electrobun.events.on(name, wrapped);
				return () => {
					for (const name of names) Electrobun.events.off(name, wrapped);
				};
			},
		});
		sessionHeld = true;
		const loginWindow = sessionWindow as BrowserWindow | null;
		if (loginWindow) {
			const credentials = await readVirtuaiCredentialsFromWebview({
				webview: loginWindow.webview,
				subscribe: onWebview,
			});
			if (credentials) {
				virtuaiWorkspaceSlug = credentials.workspaceSlug?.trim() ?? "";
				const settled = await settleVirtuaiSession({
					origin: virtuaiServer,
					credentials,
					env: process.env,
				});
				virtuaiAgents = settled.agents;
				const settledAgent = process.env.VIRTUAI_AGENT_ID?.trim();
				if (settledAgent) {
					writeVirtuaiSavedAgentId(
						virtuaiConfigPath,
						settledAgent,
						readUserDataFile,
						writeUserDataFile,
					);
				}
				const settledWorkspaceId = Number(process.env.VIRTUAI_WORKSPACE_ID ?? "");
				if (Number.isFinite(settledWorkspaceId) && settledWorkspaceId > 0 && virtuaiWorkspaceSlug) {
					writeVirtuaiSavedWorkspace(
						virtuaiConfigPath,
						{ workspaceId: settledWorkspaceId, workspaceSlug: virtuaiWorkspaceSlug },
						readUserDataFile,
						writeUserDataFile,
					);
				}
				console.error(
					`[desktop] VirtuAI chat agents: ${virtuaiAgents.length}; CLI token: ${settled.cliToken ? "yes" : "no"}; workspace: ${virtuaiWorkspaceSlug || "?"}`,
				);
			} else {
				console.error("[desktop] VirtuAI session was not readable");
			}
		}
	}
	if (!neutral && process.env.THINKRAIL_DESKTOP_HIDDEN !== "1") {
		startupSplash = await openStartupSplash(
			(options) => {
				const splash = new BrowserWindow(options);
				setWindowsWindowIcon(splash);
				return splash;
			},
			splashMessage(dialogLabels, pendingInstallVersion),
		);
	}
	const serverRuntime = (await import(
		pathToFileURL(join(runtimeDir, "server-runtime.ts")).href
	)) as DesktopServerRuntime;
	await shellEnv;
	const host = await serverRuntime.startDesktopHost({
		runtimeDir,
		staticDir: join(PATHS.VIEWS_FOLDER, "web"),
		appVersion: version,
		channel,
		posthogProjectKey,
		...(Electrobun.app.isPackaged
			? { openExternal: (url: string) => Utils.openExternal(url) }
			: {}),
	});
	setDesktopErrorReporter(host.reportError);
	const quitCoordinator = createElectrobunQuitCoordinator(
		async () => {
			virtuaiRunner.stop();
			await host.server.shutdown();
		},
		() => dialogLabels,
	);
	startupQuitCoordinator = quitCoordinator;
	Electrobun.events.on("before-quit", (event: BeforeQuitEvent) => {
		quitCoordinator.handleBeforeQuit(event);
	});
	// Keep `virtuai run --desktop` pointed at the active worktree (browser + guard).
	onVirtuaiRunnerWorkdir((workdir: string) => startVirtuaiRunner(workdir));
	// Warm the runner from the last IDE worktree once login minted a CLI token.
	if (process.env.VIRTUAI_CLI_TOKEN?.trim() && virtuaiServer) {
		try {
			const ideWorkspaces = join(homedir(), ".virtuai/ide/workspaces.json");
			if (existsSync(ideWorkspaces)) {
				const listed = JSON.parse(readFileSync(ideWorkspaces, "utf8")) as Array<{
					worktreePath?: string;
					lastActiveAt?: number;
				}>;
				const newest = [...listed].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))[0];
				if (newest?.worktreePath) startVirtuaiRunner(newest.worktreePath);
			}
		} catch (error) {
			console.error("[desktop] could not warm virtuai run from last worktree", error);
		}
	}
	const origin = `http://127.0.0.1:${host.port}`;
	const routes = new RouteStore(join(userData, "routes.json"));
	const preferences = new PreferenceStore(join(userData, "preferences.json"));
	const initialRoute = routes.read(BACKEND_PROFILE_ID, WINDOW_ID);
	const initialPreferences = preferences.read(BACKEND_PROFILE_ID, WINDOW_ID);
	const titleBarProbePath = neutral
		? undefined
		: process.env.THINKRAIL_DESKTOP_TITLE_BAR_PROBE_FILE;
	const titleBarProbe: {
		received: number;
		handled: number;
		result: TitleBarDoubleClickResult | null;
	} = { received: 0, handled: 0, result: null };
	const windowControlsProbePath = neutral
		? undefined
		: process.env.THINKRAIL_DESKTOP_WINDOW_CONTROLS_PROBE_FILE;
	const windowControlsProbe: { requests: string[]; state: NativeWindowState | null } = {
		requests: [],
		state: null,
	};
	const recordWindowControlsProbe = (update: { request?: string; state?: NativeWindowState }) => {
		if (!windowControlsProbePath) return;
		if (update.request) windowControlsProbe.requests.push(update.request);
		if (update.state) windowControlsProbe.state = update.state;
		writeReady(windowControlsProbePath, windowControlsProbe);
	};
	let mainWindow: BrowserWindow;
	const handlePageZoomGesture = createPageZoomGestureHandler({
		getPageZoom: () => mainWindow.getPageZoom(),
		setPageZoom: (zoom) => mainWindow.setPageZoom(zoom),
	});
	let handleTitleBarDoubleClick: () => Promise<void> = async () => {};
	const rpc = BrowserView.defineRPC<DesktopRpc>({
		maxRequestTime: 5000,
		handlers: {
			requests: {
				getUpdateState: () => updateController.getState(),
				getWindowState: (): NativeWindowState => readNativeWindowState(mainWindow),
				minimizeWindow: (): undefined => {
					recordWindowControlsProbe({ request: "minimize" });
					mainWindow.minimize();
				},
				toggleMaximizeWindow: (): undefined => {
					recordWindowControlsProbe({ request: "toggleMaximize" });
					if (mainWindow.isMaximized()) mainWindow.unmaximize();
					else mainWindow.maximize();
				},
				closeWindow: (): undefined => {
					recordWindowControlsProbe({ request: "close" });
					mainWindow.requestClose();
				},
				quitApp: (): undefined => {
					void quitCoordinator.quit();
				},
				checkForUpdates: async () => {
					await updateController.checkForUpdates();
					return undefined;
				},
				downloadUpdate: async () => {
					await updateController.downloadUpdate();
					return undefined;
				},
				restartToUpdate: async () => {
					await updateController.restartToUpdate();
					return undefined;
				},
				dismissInstallResult: async () => {
					await updateController.dismissInstallResult();
					return undefined;
				},
				showNotification: (input): undefined => {
					Utils.showNotification({
						title: input.title,
						body: input.body,
						...(input.subtitle === undefined ? {} : { subtitle: input.subtitle }),
						...(input.silent === undefined ? {} : { silent: input.silent }),
					});
				},
				listVirtuaiAgents: async () => {
					const server = process.env.VIRTUAI_SERVER?.trim();
					const token = process.env.VIRTUAI_TOKEN?.trim();
					const workspaceId = Number(process.env.VIRTUAI_WORKSPACE_ID);
					const cliToken = process.env.VIRTUAI_CLI_TOKEN?.trim() ?? "";
					if (server && token && Number.isFinite(workspaceId) && workspaceId > 0) {
						const credentials = {
							token,
							workspaceId,
							workspaceSlug: "",
						};
						// Console list and Completions /v1/models are independent: a console
						// outage must not blank the picker when Completions still lists agents.
						let agents: VirtuaiAgentChoice[] = [];
						try {
							agents = await fetchVirtuaiAgents(server, credentials);
						} catch {
							agents = [];
						}
						if (cliToken) {
							try {
								const completionsIds = await fetchCompletionsAgentIds(server, cliToken);
								agents = preferCompletionsAgents(agents, completionsIds);
							} catch {
								// Keep the console list when Completions is unreachable.
							}
						}
						if (agents.length > 0) {
							virtuaiAgents = agents;
							applyVirtuaiAccount(process.env, credentials, virtuaiAgents, cliToken, server);
							const settled = process.env.VIRTUAI_AGENT_ID?.trim();
							if (settled) {
								writeVirtuaiSavedAgentId(
									virtuaiConfigPath,
									settled,
									readUserDataFile,
									writeUserDataFile,
								);
							}
						}
					}
					return {
						agents: virtuaiAgents,
						selectedId: process.env.VIRTUAI_AGENT_ID ?? "",
					};
				},
				selectVirtuaiAgent: ({ agentId }): undefined => {
					if (!virtuaiAgents.some((agent) => agent.id === agentId)) return;
					const previous = process.env.VIRTUAI_AGENT_ID?.trim() ?? "";
					process.env.VIRTUAI_AGENT_ID = agentId;
					writeVirtuaiSavedAgentId(virtuaiConfigPath, agentId, readUserDataFile, writeUserDataFile);
					// Keep IDE session + Plan; drop Completions bindings so the
					// next turn opens a conversation under the new agent.
					if (previous && previous !== agentId) {
						void import("@thinkrail/server/agent").then((agentApi) => {
							agentApi.clearVirtuaiConversationBindings();
						});
					}
				},
				listVirtuaiWorkspaces: async () => {
					const server = process.env.VIRTUAI_SERVER?.trim();
					const token = process.env.VIRTUAI_TOKEN?.trim();
					let workspaces: VirtuaiWorkspaceChoice[] = [];
					if (server && token) {
						try {
							workspaces = await fetchVirtuaiWorkspaces(server, token);
						} catch {
							workspaces = [];
						}
					}
					return {
						workspaces,
						selectedId: Number(process.env.VIRTUAI_WORKSPACE_ID ?? "") || 0,
					};
				},
				selectVirtuaiWorkspace: async ({
					workspaceId,
					slug,
					name,
					role,
				}): Promise<{ ok: boolean }> => {
					const server = process.env.VIRTUAI_SERVER?.trim();
					const token = process.env.VIRTUAI_TOKEN?.trim();
					const id = Number(workspaceId);
					const workspaceSlug = slug.trim();
					if (!server || !token || !Number.isFinite(id) || id <= 0 || !workspaceSlug) {
						return { ok: false };
					}
					const previousId = Number(process.env.VIRTUAI_WORKSPACE_ID ?? "");
					const credentials = {
						token,
						workspaceId: id,
						workspaceSlug,
					};
					const settled = await settleVirtuaiSession({
						origin: server,
						credentials,
						env: process.env,
					});
					if (!settled.ok && settled.agents.length === 0) {
						return { ok: false };
					}
					virtuaiAgents = settled.agents;
					virtuaiWorkspaceSlug = workspaceSlug;
					writeVirtuaiSavedWorkspace(
						virtuaiConfigPath,
						{ workspaceId: id, workspaceSlug },
						readUserDataFile,
						writeUserDataFile,
					);
					const settledAgent = process.env.VIRTUAI_AGENT_ID?.trim();
					if (settledAgent) {
						writeVirtuaiSavedAgentId(
							virtuaiConfigPath,
							settledAgent,
							readUserDataFile,
							writeUserDataFile,
						);
					}
					if (previousId && previousId !== id) {
						void import("@thinkrail/server/agent").then((agentApi) => {
							agentApi.clearVirtuaiConversationBindings();
						});
					}
					const choice: VirtuaiWorkspaceChoice = {
						id,
						name: name.trim() || workspaceSlug,
						slug: workspaceSlug,
						...(role?.trim() ? { role: role.trim() } : {}),
					};
					if (sessionWindow) {
						try {
							sessionWindow.webview.executeJavascript(virtuaiChatWorkspaceScript(choice));
						} catch (error) {
							console.error("[desktop] Chat workspace inject failed", error);
						}
						const agentId = process.env.VIRTUAI_AGENT_ID?.trim() ?? "";
						const nextUrl = virtuaiChatUrl(server, workspaceSlug, agentId);
						shell.lastChatUrl = nextUrl;
					}
					return { ok: true };
				},
				listVirtuaiLlmModels: async () => {
					const server = process.env.VIRTUAI_SERVER?.trim();
					const token = process.env.VIRTUAI_TOKEN?.trim();
					const cliToken = process.env.VIRTUAI_CLI_TOKEN?.trim() ?? "";
					const workspaceId = Number(process.env.VIRTUAI_WORKSPACE_ID);
					let models: VirtuaiLlmChoice[] = [];
					let canSwitch = false;
					if (server && token && Number.isFinite(workspaceId) && workspaceId > 0) {
						try {
							const role = await fetchWorkspaceRoleForModelSwitch(server, token, workspaceId);
							canSwitch = roleMaySwitchModel(role);
						} catch {
							canSwitch = false;
						}
					}
					if (canSwitch && server && cliToken) {
						try {
							models = await fetchCompletionsLlmModels(server, cliToken);
						} catch {
							models = [];
						}
					}
					const selected = process.env.VIRTUAI_LLM_MODEL?.trim() ?? "";
					const listed = models.some((model) => model.id === selected);
					if (selected && !listed) delete process.env.VIRTUAI_LLM_MODEL;
					return {
						models,
						selectedId: listed ? selected : "",
						canSwitch,
					};
				},
				selectVirtuaiLlmModel: ({ modelId }): undefined => {
					const id = modelId.trim();
					if (!id) {
						delete process.env.VIRTUAI_LLM_MODEL;
						return;
					}
					process.env.VIRTUAI_LLM_MODEL = id;
				},
				getVirtuaiServer: () => ({
					server: virtuaiServer ?? channelDefaultServer,
					choices: [...VIRTUAI_SERVER_CHOICES],
					channelDefault: channelDefaultServer,
				}),
				setVirtuaiServer: ({ server }): { server: string; relogin: boolean } => {
					const written = writeVirtuaiServerOverride(
						virtuaiConfigPath,
						server,
						writeUserDataFile,
						readUserDataFile,
					);
					if (!written) {
						return {
							server: virtuaiServer ?? channelDefaultServer,
							relogin: false,
						};
					}
					const changed = written !== virtuaiServer;
					virtuaiServer = written;
					process.env.VIRTUAI_SERVER = written;
					if (changed) {
						clearVirtuaiAccount(process.env);
						virtuaiAgents = [];
						if (sessionWindow) {
							sessionWindow.webview.loadURL(virtuaiAuthUrl(written));
							sessionWindow.show();
						}
					}
					return { server: written, relogin: changed };
				},
			},
			messages: {
				reloginVirtuai: () => {
					if (reloginInFlight) return;
					reloginInFlight = (async () => {
						const server = virtuaiServer;
						const window = sessionWindow;
						if (!server || !window) return { ok: false };
						clearVirtuaiAccount(process.env);
						virtuaiAgents = [];
						const subscribeLogin = (webviewId: number, listener: (detail: unknown) => void) => {
							const names = [`did-navigate-in-page-${webviewId}`, `host-message-${webviewId}`];
							const wrapped = (event: { data?: { detail?: unknown } }) =>
								listener(event.data?.detail);
							for (const name of names) Electrobun.events.on(name, wrapped);
							return () => {
								for (const name of names) Electrobun.events.off(name, wrapped);
							};
						};
						const finishOk = async (
							credentials: NonNullable<
								Awaited<ReturnType<typeof readVirtuaiCredentialsFromWebview>>
							>,
						) => {
							virtuaiWorkspaceSlug = credentials.workspaceSlug?.trim() ?? "";
							const settled = await settleVirtuaiSession({
								origin: server,
								credentials,
								env: process.env,
							});
							virtuaiAgents = settled.agents;
							const settledAgent = process.env.VIRTUAI_AGENT_ID?.trim();
							if (settledAgent) {
								writeVirtuaiSavedAgentId(
									virtuaiConfigPath,
									settledAgent,
									readUserDataFile,
									writeUserDataFile,
								);
							}
							const settledWorkspaceId = Number(process.env.VIRTUAI_WORKSPACE_ID ?? "");
							if (
								Number.isFinite(settledWorkspaceId) &&
								settledWorkspaceId > 0 &&
								virtuaiWorkspaceSlug
							) {
								writeVirtuaiSavedWorkspace(
									virtuaiConfigPath,
									{ workspaceId: settledWorkspaceId, workspaceSlug: virtuaiWorkspaceSlug },
									readUserDataFile,
									writeUserDataFile,
								);
							}
							console.error(
								`[desktop] VirtuAI re-login: agents=${virtuaiAgents.length}; CLI token: ${settled.cliToken ? "yes" : "no"}; workspace: ${virtuaiWorkspaceSlug || "?"}`,
							);
							if (!settled.ok) return false;
							window.hide();
							mainWindow.activate();
							shell.showDev();
							try {
								const ideWorkspaces = join(homedir(), ".virtuai/ide/workspaces.json");
								if (existsSync(ideWorkspaces)) {
									const listed = JSON.parse(readFileSync(ideWorkspaces, "utf8")) as Array<{
										worktreePath?: string;
										lastActiveAt?: number;
									}>;
									const newest = [...listed].sort(
										(a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0),
									)[0];
									if (newest?.worktreePath) startVirtuaiRunner(newest.worktreePath);
								}
							} catch (error) {
								console.error("[desktop] could not warm virtuai run after re-login", error);
							}
							return true;
						};
						window.webview.loadURL(virtuaiAuthUrl(server));
						window.show();
						const abort = new Promise<void>((resolve) => {
							dismissRelogin = resolve;
						});
						// Prefer reminting from an intact console session (CLI token missing/expired).
						let sessionOk = await waitForVirtuaiSession({
							webview: window.webview,
							subscribe: subscribeLogin,
							abort,
						});
						if (sessionOk) {
							const existing = await readVirtuaiCredentialsFromWebview({
								webview: window.webview,
								subscribe: onWebview,
								timeoutMs: 10_000,
							});
							if (existing && (await finishOk(existing))) {
								dismissRelogin = null;
								return { ok: true };
							}
						}
						// Console session was missing or rejected — force a fresh login.
						window.webview.executeJavascript(VIRTUAI_CLEAR_SESSION_SCRIPT);
						window.webview.loadURL(virtuaiAuthUrl(server));
						sessionOk = await waitForVirtuaiSession({
							webview: window.webview,
							subscribe: subscribeLogin,
							abort,
						});
						dismissRelogin = null;
						if (!sessionOk) return { ok: false };
						const credentials = await readVirtuaiCredentialsFromWebview({
							webview: window.webview,
							subscribe: onWebview,
							timeoutMs: 10_000,
						});
						if (!credentials) return { ok: false };
						return { ok: await finishOk(credentials) };
					})().finally(() => {
						reloginInFlight = null;
						dismissRelogin = null;
					});
				},
				titleBarDoubleClick: () => {
					if (titleBarProbePath) {
						titleBarProbe.received += 1;
						writeReady(titleBarProbePath, titleBarProbe);
					}
					void handleTitleBarDoubleClick();
				},
				pageZoomRequested: ({ action }) => {
					mainWindow.setPageZoom(nextPageZoom(mainWindow.getPageZoom(), action));
				},
				pageZoomGestureRequested: handlePageZoomGesture,
				openVirtuaiSkills: () => {
					openVirtuaiSkills();
				},
				openVirtuaiMcp: () => {
					openVirtuaiMcp();
				},
				openVirtuaiAgents: () => {
					openVirtuaiAgents();
				},
				switchVirtuaiShell: ({ mode }) => {
					if (mode === "chat") shell.showChat();
					else shell.showDev();
				},
				menuLabelsChanged: ({ labels }) => {
					const menuLabels = readMenuLabels(labels);
					dialogLabels = readDialogLabels(labels);
					if (!neutral) writeNativeLabels(nativeLabelsPath(), { ...menuLabels, ...dialogLabels });
					if (applicationMenuInstalled) {
						installDesktopApplicationMenu(ApplicationMenu, process.platform, menuLabels);
					}
				},
				routeChanged: ({ hash }) => {
					if (!neutral) routes.write(BACKEND_PROFILE_ID, WINDOW_ID, hash);
				},
				preferenceWrite: (payload) => {
					if (neutral) return;
					const preference = readDesktopPreferenceWrite(payload);
					if (
						preference &&
						!preferences.write(BACKEND_PROFILE_ID, WINDOW_ID, preference.key, preference.value)
					) {
						console.error("[desktop] could not save a local preference");
					}
				},
				preferenceRemove: (payload) => {
					if (neutral) return;
					const preference = readDesktopPreferenceRemove(payload);
					if (preference && !preferences.remove(BACKEND_PROFILE_ID, WINDOW_ID, preference.key)) {
						console.error("[desktop] could not remove a local preference");
					}
				},
			},
		},
	});
	const windowChrome = desktopWindowChrome(process.platform);
	const preloadSource = neutral
		? null
		: await Bun.file(join(PATHS.VIEWS_FOLDER, "preload", "index.js")).text();
	const preload =
		preloadSource === null
			? null
			: injectInitialWindowChrome(
					injectInitialDesktopPreferences(preloadSource, initialPreferences),
					windowChromePreloadSeed(windowChrome),
				);
	mainWindow = new BrowserWindow({
		title: "VirtuAI",
		url: neutral ? "about:blank" : `${origin}/${initialRoute}`,
		preload,
		...(neutral ? {} : { rpc }),
		hidden:
			process.env.THINKRAIL_DESKTOP_HIDDEN === "1" ||
			process.env.THINKRAIL_DESKTOP_E2E_HOST === "1",
		frame: { x: 80, y: 60, width: 1440, height: 920 },
		...(neutral
			? {}
			: {
					titleBarStyle: windowChrome.titleBarStyle,
					...(windowChrome.trafficLightOffset
						? { trafficLightOffset: windowChrome.trafficLightOffset }
						: {}),
				}),
	});
	setWindowsWindowIcon(mainWindow);
	shell.showDev = () => {
		shell.mode = "dev";
		// Chat may have changed the agent in the URL; keep Dev's picker in sync.
		const fromChat = shell.lastChatUrl?.trim() ?? "";
		if (fromChat) {
			try {
				const agentId = new URL(fromChat).searchParams.get("agent")?.trim() ?? "";
				if (agentId && virtuaiAgents.some((agent) => agent.id === agentId)) {
					process.env.VIRTUAI_AGENT_ID = agentId;
					writeVirtuaiSavedAgentId(virtuaiConfigPath, agentId, readUserDataFile, writeUserDataFile);
				}
			} catch {
				// Keep the last Completions selection.
			}
		}
		sessionWindow?.hide();
		mainWindow.show();
		mainWindow.activate();
	};
	shell.showChat = (url?: string | null) => {
		shell.mode = "chat";
		const agentId = process.env.VIRTUAI_AGENT_ID?.trim() ?? "";
		const preferred =
			url?.trim() ||
			shell.lastChatUrl ||
			(virtuaiServer && virtuaiWorkspaceSlug && agentId
				? virtuaiChatUrl(virtuaiServer, virtuaiWorkspaceSlug, agentId)
				: null);
		// Prefer the Dev-selected agent over a stale lastChatUrl agent (default/auto).
		const nextUrl = preferred && agentId ? chatUrlWithStickyAgent(preferred, agentId) : preferred;
		if (nextUrl && sessionWindow) {
			shell.lastChatUrl = nextUrl;
			sessionWindow.webview.loadURL(nextUrl);
		}
		mainWindow.hide();
		sessionWindow?.show();
		sessionWindow?.activate();
	};
	shell.applyOpen = (target: VirtuaiOpenTarget) => {
		shell.lastChatUrl = target.url;
		if (target.agentId && virtuaiAgents.some((agent) => agent.id === target.agentId)) {
			process.env.VIRTUAI_AGENT_ID = target.agentId;
			writeVirtuaiSavedAgentId(
				virtuaiConfigPath,
				target.agentId,
				readUserDataFile,
				writeUserDataFile,
			);
		} else if (target.agentId) {
			process.env.VIRTUAI_AGENT_ID = target.agentId;
		}
		if (target.workspaceSlug) virtuaiWorkspaceSlug = target.workspaceSlug;
		if (target.mode === "chat") shell.showChat(target.url);
		else {
			// Dev binds Completions to the agent; Chat keeps the same conversation URL.
			shell.showDev();
		}
	};
	Electrobun.events.on("open-url", (event: { data?: { url?: string } }) => {
		const raw = event.data?.url ?? "";
		const target = parseVirtuaiOpenUrl(raw);
		if (!target) return;
		shell.applyOpen(target);
	});
	mainWindow.on("close", () => {
		releaseSession = true;
		sessionWindow?.close();
	});
	if (!neutral) {
		mainWindow.webview.setNavigationRules(windowNavigationRules(origin));
		handleTitleBarDoubleClick = createTitleBarDoubleClickHandler({
			enabled: windowChrome.titleBarDoubleClick,
			window: mainWindow,
			...(titleBarProbePath
				? {
						onHandled: (result) => {
							titleBarProbe.handled += 1;
							titleBarProbe.result = result;
							writeReady(titleBarProbePath, titleBarProbe);
						},
					}
				: {}),
		});
		if (windowChrome.restoreFrameControls) {
			const handle = mainWindow.ptr;
			if (handle) {
				try {
					restoreWindowsFrameControls(handle, loadWindowsFrameApi());
				} catch (error) {
					desktopError("windows_frame", "could not restore the Windows frame controls", error);
				}
			}
		}
		installWindowChromeGeometry(
			mainWindow,
			() => windowChromeGeometry(windowChrome, mainWindow.isFullScreen()),
			(geometry) => rpc.send.windowChromeChanged(geometry),
		);
		if (windowChrome.windowControls) {
			installWindowChromePublisher(
				mainWindow,
				() => readNativeWindowState(mainWindow),
				(state) => {
					recordWindowControlsProbe({ state });
					rpc.send.windowStateChanged(state);
				},
				sameNativeWindowState,
			);
		}
	}
	const navigationProbePath = neutral
		? undefined
		: process.env.THINKRAIL_DESKTOP_NAVIGATION_PROBE_FILE;
	const navigationProbeOrigin = navigationProbePath
		? process.env.THINKRAIL_DESKTOP_NAVIGATION_PROBE_ORIGIN
		: undefined;
	const navigationProbe = {
		opened: [] as string[],
		verdicts: [] as string[],
		commits: [] as string[],
	};
	const removeNavigationListeners = installExternalNavigation(
		Electrobun.events,
		mainWindow.webview.id,
		origin,
		(url) => {
			if (!navigationProbePath) {
				Utils.openExternal(url);
				return;
			}
			navigationProbe.opened.push(url);
			writeReady(navigationProbePath, navigationProbe);
		},
	);
	mainWindow.on("close", removeNavigationListeners);
	if (navigationProbePath) {
		const record = (into: string[]) => (event: { data: { detail: unknown } }) => {
			into.push(String(event.data.detail).slice(0, 2_048));
			writeReady(navigationProbePath, navigationProbe);
		};
		const probes = [
			[`will-navigate-${mainWindow.webview.id}`, record(navigationProbe.verdicts)],
			[`did-commit-navigation-${mainWindow.webview.id}`, record(navigationProbe.commits)],
		] as const;
		for (const [name, listener] of probes) Electrobun.events.on(name, listener);
		mainWindow.on("close", () => {
			for (const [name, listener] of probes) Electrobun.events.off(name, listener);
		});
	}
	const releaseStartupSplash = startupSplash
		? handOffStartupSplash(startupSplash, mainWindow)
		: undefined;
	mainWindow.on("focus", () => rpc.send.windowFocusChanged({ focused: true }));
	mainWindow.on("blur", () => rpc.send.windowFocusChanged({ focused: false }));
	updateController.subscribe((state) => rpc.send.updateStateChanged(state));
	resumeVirtuaiHistory = (sessionId: string) => {
		const id = sessionId.trim();
		if (!id) return;
		try {
			rpc.send.resumeVirtuaiHistory({ sessionId: id });
		} catch (error) {
			console.error("[desktop] resumeVirtuaiHistory failed", error);
		}
	};
	menuTarget = {
		hintVisible: () => !mainWindow.isMinimized(),
		showHint: (hint) => rpc.send.quitHintChanged({ hint }),
		command: (command) => rpc.send.nativeCommand({ command }),
	};

	let ready = false;
	const startAttributionClaim = attributionClaimOnFirstReadiness(() =>
		host.server.startAttributionClaim(),
	);
	mainWindow.webview.on("dom-ready", () => {
		if (ready) return;
		ready = true;
		releaseStartupSplash?.();
		startupSplash = undefined;
		startAttributionClaim();
		updateController.start();
		const readyPath = process.env.THINKRAIL_DESKTOP_READY_FILE;
		if (readyPath) {
			writeReady(readyPath, {
				origin,
				runtimeDir,
				applicationMenuInstalled,
				pid: process.pid,
				launcherPid: Number(process.env.ELECTROBUN_LAUNCHER_PID),
				windowUrl: neutral ? "about:blank" : `${origin}/${initialRoute}`,
				mode: neutral ? "host" : "ui",
			});
		}
		setTimeout(stampWindowsTaskbarShortcuts, 0);
	});

	const controlPath = process.env.THINKRAIL_DESKTOP_CONTROL_FILE;
	if (controlPath) {
		const navigationProbeCommands = new Set<string>();
		const titleBarProbeCommands = new Set<string>();
		const windowControlsProbeCommands = new Set<string>();
		const poll = setInterval(() => {
			if (!existsSync(controlPath)) return;
			if (navigationProbePath || titleBarProbePath || windowControlsProbePath) {
				const command = readFileSync(controlPath, "utf8");
				const navigationProbeScript =
					navigationProbeOrigin && Object.hasOwn(NAVIGATION_PROBE_SCRIPTS, command)
						? NAVIGATION_PROBE_SCRIPTS[command]
						: undefined;
				if (navigationProbeScript && !navigationProbeCommands.has(command)) {
					navigationProbeCommands.add(command);
					mainWindow.webview.executeJavascript(
						navigationProbeScript(`${navigationProbeOrigin}/${command}`),
					);
				}
				const titleBarTargets =
					titleBarProbePath && Object.hasOwn(TITLE_BAR_PROBE_TARGETS, command)
						? TITLE_BAR_PROBE_TARGETS[command]
						: undefined;
				if (titleBarTargets && !titleBarProbeCommands.has(command)) {
					titleBarProbeCommands.add(command);
					mainWindow.webview.executeJavascript(titleBarProbeScript(titleBarTargets));
				}
				const windowControlsTarget =
					windowControlsProbePath && Object.hasOwn(WINDOW_CONTROLS_PROBE_TARGETS, command)
						? WINDOW_CONTROLS_PROBE_TARGETS[command]
						: undefined;
				if (windowControlsTarget && !windowControlsProbeCommands.has(command)) {
					windowControlsProbeCommands.add(command);
					mainWindow.webview.executeJavascript(windowControlsProbeScript(windowControlsTarget));
				}
				if (command !== "stop") return;
			}
			clearInterval(poll);
			Utils.quit();
		}, 50);
	}
	void mainWindow;
}

try {
	await start();
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	desktopError("startup", message, error);
	startupSplash?.hide();
	try {
		const labels = readDialogLabels(readNativeLabels(nativeLabelsPath()));
		await Utils.showMessageBox({
			type: "error",
			title: labels["desktop.dialog.startFailed"],
			message: labels["desktop.dialog.startFailed"],
			detail: message,
			buttons: [labels["desktop.dialog.quit"]],
		});
	} finally {
		if (startupQuitCoordinator) await startupQuitCoordinator.quit();
		else Utils.quit();
	}
}
