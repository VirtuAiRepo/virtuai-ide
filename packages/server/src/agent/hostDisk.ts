/**
 * Jailed file and shell work against the IDE workdir.
 * VirtuAI never mounts this folder; the IDE applies tools here.
 *
 * Path tools (read/write/edit/delete/grep/glob) stay inside the workdir (and
 * any explicitly allowed roots). Bash is asked for approval AND scanned for
 * absolute/`~`/`$HOME` paths so a command cannot wander into Photos, iCloud
 * Drive, Desktop, or the rest of the home folder and trip macOS TCC prompts.
 */

import { spawnSync } from "node:child_process";
import {
	type Dirent,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

export const DECLINED =
	"Command not run: the user did not authorize it (declined). They may run it " +
	"themselves; if they do, its output will be sent to you. Do not try to run it " +
	"another way — wait, or continue without it.";

export const OUTSIDE_WORKDIR = "outside the working directory (and not on the allowlist)";

export const SENSITIVE_DENIED =
	"blocked: path is a protected macOS location (Photos, iCloud Drive, " +
	"Pictures, Desktop, Documents, Downloads, or Library). Access requires " +
	"explicit user intent — keep work inside the project folder.";

export type HostAsk = (command: string) => boolean | Promise<boolean>;

export interface HostCall {
	kind: "read" | "write" | "edit" | "delete" | "search" | "glob" | "run";
	path?: string | null;
	content?: string | null;
	old?: string | null;
	new?: string | null;
	pattern?: string | null;
	command?: string | null;
}

export interface HostApplyOptions {
	/** Extra absolute roots the turn may touch (in addition to workdir). */
	allowedRoots?: string[];
}

/** Well-known home folders that trigger macOS TCC / privacy prompts. */
const SENSITIVE_HOME_NAMES = [
	"Pictures",
	"Desktop",
	"Documents",
	"Downloads",
	"Library",
	"Movies",
	"Music",
] as const;

/** Absolute path inside workdir (or an allowed root), or null when it escapes. */
export function jailPath(
	workdir: string,
	raw: string | null | undefined,
	allowedRoots: string[] = [],
): string | null {
	const roots = normalizeRoots(workdir, allowedRoots);
	const candidate = raw?.trim() ? raw.trim() : ".";
	const absolute = resolve(roots[0], candidate);
	if (isSensitivePath(absolute)) return null;
	return rootContaining(absolute, roots);
}

/** True when ``absolute`` is under a TCC-sensitive macOS location (unless that
 * location *is* the workspace itself). */
export function isSensitivePath(absolute: string, workdir?: string): boolean {
	const abs = resolve(absolute);
	if (workdir) {
		const root = resolve(workdir);
		if (abs === root || abs.startsWith(root + sep)) return false;
	}
	const home = resolve(homedir());
	const lower = abs.toLowerCase();
	// Photos library bundle + common Photos paths
	if (lower.includes(".photoslibrary") || lower.includes("/photos library")) {
		return true;
	}
	// iCloud Drive (Mobile Documents) and CloudDocs
	if (
		lower.includes(`${sep}mobile documents${sep}`) ||
		lower.includes(`${sep}clouddocs${sep}`) ||
		lower.includes("com~apple~clouddocs")
	) {
		return true;
	}
	for (const name of SENSITIVE_HOME_NAMES) {
		const base = join(home, name);
		if (abs === base || abs.startsWith(base + sep)) return true;
	}
	return false;
}

/**
 * Scan a shell command for path tokens that leave the jail or hit a sensitive
 * location. Returns a denial message, or null when the command may run.
 */
export function denyShellCommand(
	command: string,
	workdir: string,
	allowedRoots: string[] = [],
): string | null {
	const roots = normalizeRoots(workdir, allowedRoots);
	const home = resolve(homedir());
	// Expand ~ / $HOME once so later token checks see real paths.
	const expanded = command
		.replace(/\$\{HOME\}/g, home)
		.replace(/\$HOME/g, home)
		.replace(/(^|[\s"'`;|&])~\//g, `$1${home}/`)
		.replace(/(^|[\s"'`;|&])~(?=[\s"'`;|&]|$)/g, `$1${home}`);
	// Bare home / /Users probes — never allow broad scans of the user's home.
	if (
		/(?:^|[\s"'`;|&])(?:ls|find|mdfind|du|tree|stat|cat|head|tail|less|rg|grep|fd)\s+(?:\/Users\/[^/\s]+(?![/\w]))/.test(
			expanded,
		) ||
		/(?:^|[\s"'`;|&])(?:ls|find|mdfind|du|tree)\s+\/Users(?:\s|$|["';|&])/.test(expanded)
	) {
		return SENSITIVE_DENIED;
	}
	// ``cd ..`` has no slash, so pathTokens used to miss it — that let a Build
	// clone land in the parent of the IDE workdir (virtuai-guardian incident).
	if (/(?:^|[\s;|&])cd\s+\.\.(?:\s|$|[/;|&])/.test(expanded)) {
		return `${OUTSIDE_WORKDIR}: ..`;
	}
	for (const token of pathTokens(expanded)) {
		const absolute = token.startsWith("/") ? resolve(token) : resolve(roots[0], token);
		if (isSensitivePath(absolute, roots[0])) return SENSITIVE_DENIED;
		// Relative escapes (``../repo``, ``..``) must be refused the same as
		// absolute ones — otherwise ``git clone url ../name`` bypasses the jail.
		if (!rootContaining(absolute, roots)) {
			return `${OUTSIDE_WORKDIR}: ${token}`;
		}
	}
	return null;
}

export async function applyHostCall(
	call: HostCall,
	workdir: string,
	ask: HostAsk | null = null,
	options: HostApplyOptions = {},
): Promise<string> {
	const roots = normalizeRoots(workdir, options.allowedRoots ?? []);
	const root = roots[0];
	if (call.kind === "run") {
		const command = call.command || "";
		const pathDenial = denyShellCommand(command, root, roots.slice(1));
		if (pathDenial) return pathDenial;
		const allowed = ask ? await ask(command) : false;
		if (!allowed) return DECLINED;
		const completed = spawnSync("/bin/sh", ["-c", command], {
			cwd: root,
			encoding: "utf8",
			timeout: 60_000,
		});
		const output = `${completed.stdout || ""}${completed.stderr || ""}`;
		return output || `exit ${completed.status ?? 1}`;
	}
	if (call.kind === "search") return search(root, call.pattern || "");
	if (call.kind === "glob") return glob(root, call.pattern || "");
	const absolute = jailPath(root, call.path, roots.slice(1));
	if (!absolute) {
		const candidate = call.path?.trim() ? call.path.trim() : ".";
		const resolved = resolve(root, candidate);
		if (isSensitivePath(resolved, root)) return SENSITIVE_DENIED;
		return `${OUTSIDE_WORKDIR} (${root})`;
	}
	if (call.kind === "read") {
		if (!existsSync(absolute) || !statSync(absolute).isFile()) return "File not found.";
		return readFileSync(absolute, "utf8");
	}
	if (call.kind === "write") {
		mkdirSync(dirname(absolute), { recursive: true });
		writeFileSync(absolute, call.content || "", "utf8");
		return "wrote";
	}
	if (call.kind === "edit") {
		if (!existsSync(absolute) || !statSync(absolute).isFile()) return "File not found.";
		const text = readFileSync(absolute, "utf8");
		const old = call.old || "";
		const next = call.new || "";
		if (!old || !text.includes(old)) return "The text to replace was not found.";
		writeFileSync(absolute, text.replace(old, next), "utf8");
		return "edited";
	}
	if (call.kind === "delete") {
		if (!existsSync(absolute)) return "File not found.";
		const info = statSync(absolute);
		if (info.isDirectory()) {
			rmSync(absolute, { recursive: true, force: true });
			return "deleted directory";
		}
		unlinkSync(absolute);
		return "deleted";
	}
	return `This desktop does not run ${call.kind}.`;
}

function search(root: string, pattern: string): string {
	if (!pattern) return "";
	const lines: string[] = [];
	walk(root, (file, rel) => {
		if (lines.length >= 100) return false;
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			return true;
		}
		for (const [index, line] of text.split("\n").entries()) {
			if (line.includes(pattern)) {
				lines.push(`${rel}:${index + 1}:${line}`);
				if (lines.length >= 100) return false;
			}
		}
		return true;
	});
	return lines.join("\n");
}

function glob(root: string, pattern: string): string {
	if (!pattern || pattern.startsWith("/") || pattern.startsWith("~")) return "";
	if (pattern.includes("..")) return "";
	const found: string[] = [];
	const base = resolve(root);
	const regex = globToRegExp(pattern);
	walk(base, (_file, rel) => {
		if (regex.test(rel)) {
			found.push(rel);
			if (found.length >= 200) return false;
		}
		return true;
	});
	return found.join("\n");
}

function globToRegExp(pattern: string): RegExp {
	let out = "^";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i] ?? "";
		if (ch === "*" && pattern[i + 1] === "*") {
			out += ".*";
			i++;
			if (pattern[i + 1] === "/" || pattern[i + 1] === sep) i++;
		} else if (ch === "*") out += "[^/]*";
		else if (ch === "?") out += "[^/]";
		else if (".+^$()[]{}|\\".includes(ch)) out += `\\${ch}`;
		else out += ch;
	}
	out += "$";
	return new RegExp(out);
}

function walk(root: string, visit: (absolute: string, rel: string) => boolean): void {
	const stack = [root];
	while (stack.length) {
		const dir = stack.pop();
		if (!dir) continue;
		if (isSensitivePath(dir, root)) continue;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const absolute = join(dir, entry.name);
			const rel = relative(root, absolute);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				stack.push(absolute);
				continue;
			}
			if (entry.isFile() && !visit(absolute, rel)) return;
		}
	}
}

export function hostCallFromTool(name: string, args: Record<string, unknown>): HostCall | null {
	const path = str(args.path) || str(args.file_path) || str(args.filePath);
	switch (name) {
		case "read":
			return { kind: "read", path };
		case "write":
			return { kind: "write", path, content: str(args.content) ?? "" };
		case "edit":
			return {
				kind: "edit",
				path,
				old: str(args.old) || str(args.oldString) || str(args.old_string) || "",
				new: str(args.new) || str(args.newString) || str(args.new_string) || "",
			};
		case "delete":
		case "rm":
		case "remove":
			return { kind: "delete", path };
		case "grep":
			return { kind: "search", pattern: str(args.pattern) || str(args.query) || "" };
		case "glob":
			return { kind: "glob", pattern: str(args.pattern) || "" };
		case "bash":
			return { kind: "run", command: str(args.command) || "" };
		default:
			return null;
	}
}

function str(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function normalizeRoots(workdir: string, allowedRoots: string[]): [string, ...string[]] {
	const out: [string, ...string[]] = [resolve(workdir)];
	for (const raw of allowedRoots) {
		if (!raw?.trim()) continue;
		const abs = resolve(raw.trim());
		if (isSensitivePath(abs)) continue;
		if (!out.includes(abs)) out.push(abs);
	}
	return out;
}

function rootContaining(absolute: string, roots: string[]): string | null {
	const abs = resolve(absolute);
	for (const root of roots) {
		const r = resolve(root);
		if (abs === r || abs.startsWith(r + sep)) return abs;
	}
	return null;
}

/** Path-like tokens in a shell command (absolute, ``..``, or relative with separators). */
function pathTokens(command: string): string[] {
	const tokens: string[] = [];
	const re =
		/(?:^|[\s="'`;|&()])((?:\/(?:Users|home|private|Volumes|tmp|var|etc|opt)(?:\/[^\s"'`;|&()]*)?)|(?:\.\.(?:\/[^\s"'`;|&()]*)?)|(?:\.[/][^\s"'`;|&()]+))/g;
	let match = re.exec(command);
	while (match) {
		const token = match[1];
		if (token) tokens.push(token);
		match = re.exec(command);
	}
	return tokens;
}
