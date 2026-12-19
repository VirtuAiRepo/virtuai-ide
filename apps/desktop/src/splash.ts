import type { DesktopDialogLabels } from "./nativeLabels";

const SPLASH_SIZE = { width: 360, height: 200 } as const;
export const SPLASH_READY_TIMEOUT_MS = 500;

/** VirtuAI mark (headset + chat bubble), same artwork as /virtuai-mark.png. */
const SPLASH_MARK_DATA_URI =
	"data:image/png;base64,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";

export interface SplashWindow {
	center(): void;
	hide(): void;
	close(): void;
	on(event: "close", listener: () => void): void;
	webview: { on(event: "dom-ready", listener: () => void): void };
}

export interface SplashMainWindow {
	on(event: "close", listener: () => void): void;
	activate(): void;
}

export interface SplashWindowOptions {
	title: string;
	url: string;
	frame: { x: number; y: number; width: number; height: number };
	titleBarStyle: "hidden";
}

export interface StartupSplash {
	hide(): void;
	close(): void;
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

export function splashMessage(
	labels: Pick<DesktopDialogLabels, "desktop.splash.finishingUpdate" | "desktop.splash.starting">,
	pendingInstallVersion: string | null,
): string {
	return pendingInstallVersion
		? labels["desktop.splash.finishingUpdate"].replaceAll("{{version}}", pendingInstallVersion)
		: labels["desktop.splash.starting"];
}

export function splashDocument(message: string): string {
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="dark light"><title>VirtuAI</title><style>
:root{--bg:#09090b;--fg:#f4f4f5;--muted:#babac1;--accent:#46c1c1;--track:#27272a}
@media (prefers-color-scheme: light){:root{--bg:#ffffff;--fg:#27272a;--muted:#52525b;--accent:#2b7d80;--track:#e4e4e7}}
html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);cursor:default;user-select:none;-webkit-user-select:none}
body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;font:13px/1.4 system-ui,"Segoe UI",sans-serif}
.mark{display:block;height:56px;width:auto}
.message{color:var(--muted)}
.bar{width:220px;height:3px;border-radius:2px;background:var(--track);overflow:hidden}
.bar i{display:block;width:35%;height:100%;border-radius:2px;background:var(--accent);animation:slide 1.2s ease-in-out infinite}
@keyframes slide{from{transform:translateX(-100%)}to{transform:translateX(290%)}}
@media (prefers-reduced-motion: reduce){.bar i{animation:none;width:100%;opacity:.5}}
</style></head><body><img class="mark" alt="VirtuAI" width="66" height="56" src="${SPLASH_MARK_DATA_URI}"/><div class="message" role="status">${escapeHtml(message)}</div><div class="bar"><i></i></div></body></html>`;
}

export async function openStartupSplash(
	createWindow: (options: SplashWindowOptions) => SplashWindow,
	message: string,
	readyTimeoutMs = SPLASH_READY_TIMEOUT_MS,
): Promise<StartupSplash> {
	const window = createWindow({
		title: "VirtuAI",
		url: `data:text/html;charset=utf-8,${encodeURIComponent(splashDocument(message))}`,
		frame: { x: 0, y: 0, ...SPLASH_SIZE },
		titleBarStyle: "hidden",
	});
	window.center();
	await new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, readyTimeoutMs);
		window.webview.on("dom-ready", () => {
			clearTimeout(timer);
			resolve();
		});
	});
	let closed = false;
	window.on("close", () => {
		closed = true;
	});
	return {
		hide: () => {
			if (!closed) window.hide();
		},
		close: () => {
			if (closed) return;
			closed = true;
			window.close();
		},
	};
}

export function handOffStartupSplash(
	splash: StartupSplash,
	mainWindow: SplashMainWindow,
): () => void {
	let released = false;
	const release = (activate: boolean): void => {
		if (released) return;
		released = true;
		splash.close();
		if (activate) mainWindow.activate();
	};
	mainWindow.on("close", () => release(false));
	return () => release(true);
}
