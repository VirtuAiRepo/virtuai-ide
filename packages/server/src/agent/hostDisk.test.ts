import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyHostCall,
	DECLINED,
	denyShellCommand,
	isSensitivePath,
	jailPath,
	OUTSIDE_WORKDIR,
	SENSITIVE_DENIED,
} from "./hostDisk";

test("jailPath keeps in-tree paths and refuses escape", () => {
	const root = mkdtempSync(join(tmpdir(), "jail-"));
	mkdirSync(join(root, "nested"));
	expect(jailPath(root, "nested/file.txt")).toBe(join(root, "nested/file.txt"));
	expect(jailPath(root, ".")).toBe(root);
	expect(jailPath(root, "../escape")).toBeNull();
	expect(jailPath(root, join(root, "..", "elsewhere"))).toBeNull();
});

test("jailPath allows an explicit extra root and still refuses others", () => {
	const root = mkdtempSync(join(tmpdir(), "jail-root-"));
	const sibling = mkdtempSync(join(tmpdir(), "jail-sib-"));
	writeFileSync(join(sibling, "x.txt"), "ok");
	expect(jailPath(root, join(sibling, "x.txt"), [sibling])).toBe(join(sibling, "x.txt"));
	expect(jailPath(root, join(tmpdir(), "nope.txt"), [sibling])).toBeNull();
});

test("isSensitivePath flags Photos, iCloud, and home folders", () => {
	const home = homedir();
	expect(isSensitivePath(join(home, "Pictures", "img.png"))).toBe(true);
	expect(isSensitivePath(join(home, "Desktop", "shot.png"))).toBe(true);
	expect(isSensitivePath(join(home, "Documents", "a.pdf"))).toBe(true);
	expect(isSensitivePath(join(home, "Downloads", "a.zip"))).toBe(true);
	expect(isSensitivePath(join(home, "Library", "Preferences"))).toBe(true);
	expect(
		isSensitivePath(
			join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "x"),
		),
	).toBe(true);
	expect(isSensitivePath(join(home, "Pictures", "Photos Library.photoslibrary"))).toBe(
		true,
	);
	const project = mkdtempSync(join(tmpdir(), "proj-"));
	expect(isSensitivePath(join(project, "Screenshot.png"), project)).toBe(false);
});

test("read/write/edit stay inside the workdir", async () => {
	const root = mkdtempSync(join(tmpdir(), "disk-"));
	expect(await applyHostCall({ kind: "write", path: "a.txt", content: "one" }, root)).toBe(
		"wrote",
	);
	expect(await applyHostCall({ kind: "read", path: "a.txt" }, root)).toBe("one");
	expect(
		await applyHostCall({ kind: "edit", path: "a.txt", old: "one", new: "two" }, root),
	).toBe("edited");
	expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("two");
	expect(await applyHostCall({ kind: "read", path: "../outside.txt" }, root)).toContain(
		OUTSIDE_WORKDIR,
	);
});

test("read of a sensitive absolute path is denied even when asked", async () => {
	const root = mkdtempSync(join(tmpdir(), "sens-"));
	const pictures = join(homedir(), "Pictures", "secret.png");
	const result = await applyHostCall({ kind: "read", path: pictures }, root);
	expect(result).toBe(SENSITIVE_DENIED);
});

test("bash declines without ask and runs when allowed", async () => {
	const root = mkdtempSync(join(tmpdir(), "bash-"));
	writeFileSync(join(root, "x"), "ok");
	expect(await applyHostCall({ kind: "run", command: "cat x" }, root)).toBe(DECLINED);
	expect(await applyHostCall({ kind: "run", command: "cat x" }, root, () => true)).toBe("ok");
});

test("bash cannot touch absolute paths outside the workdir", async () => {
	const root = mkdtempSync(join(tmpdir(), "bash-out-"));
	const outside = mkdtempSync(join(tmpdir(), "outside-"));
	writeFileSync(join(outside, "secret.txt"), "nope");
	const result = await applyHostCall(
		{ kind: "run", command: `cat ${join(outside, "secret.txt")}` },
		root,
		() => true,
	);
	expect(result).toContain(OUTSIDE_WORKDIR);
});

test("bash refuses parent-dir clone escapes (cd .. / ../dest)", () => {
	// Build incident: workdir …/virtuai-guardian/virtuai-guardian, clone landed in
	// …/virtuai-guardian/gcp-abuse-guardian via relative parent escape.
	const root = "/Users/pc/workspace/virtuai-guardian/virtuai-guardian";
	const cases = [
		"cd .. && git clone --depth 1 https://github.com/uCloud-Global/gcp-abuse-guardian",
		"cd .. && git clone --depth 1 https://github.com/uCloud-Global/gcp-abuse-guardian gcp-abuse-guardian",
		"git clone --depth 1 https://github.com/uCloud-Global/gcp-abuse-guardian ../gcp-abuse-guardian",
		"mkdir -p ../gcp-abuse-guardian && git clone https://github.com/uCloud-Global/gcp-abuse-guardian ../gcp-abuse-guardian",
	];
	for (const command of cases) {
		expect(denyShellCommand(command, root)).toContain(OUTSIDE_WORKDIR);
	}
	// Default in-workdir clone stays allowed.
	expect(
		denyShellCommand(
			"git clone --depth 1 https://github.com/uCloud-Global/gcp-abuse-guardian",
			root,
		),
	).toBeNull();
	expect(
		denyShellCommand(
			"git clone --depth 1 https://github.com/uCloud-Global/gcp-abuse-guardian ./gcp-abuse-guardian",
			root,
		),
	).toBeNull();
});

test("bash cannot scan home or protected macOS folders", async () => {
	const root = mkdtempSync(join(tmpdir(), "bash-home-"));
	const cases = [
		"ls ~",
		"ls $HOME",
		"find ~/Pictures -name '*.png'",
		`ls ${join(homedir(), "Desktop")}`,
		`grep -r foo "${join(homedir(), "Library", "Mobile Documents")}"`,
		"mdfind -onlyin ~/Documents secret",
	];
	for (const command of cases) {
		const denial = denyShellCommand(command, root);
		expect(denial === SENSITIVE_DENIED || denial?.includes(OUTSIDE_WORKDIR)).toBe(true);
		const result = await applyHostCall({ kind: "run", command }, root, () => true);
		expect(result === SENSITIVE_DENIED || result.includes(OUTSIDE_WORKDIR)).toBe(true);
	}
});

test("bash may use an explicit allowlisted sibling root", async () => {
	const root = mkdtempSync(join(tmpdir(), "bash-allow-"));
	const sibling = mkdtempSync(join(tmpdir(), "bash-sib-"));
	writeFileSync(join(sibling, "ok.txt"), "yes");
	const result = await applyHostCall(
		{ kind: "run", command: `cat ${join(sibling, "ok.txt")}` },
		root,
		() => true,
		{ allowedRoots: [sibling] },
	);
	expect(result).toBe("yes");
});

test("glob refuses absolute and parent patterns", async () => {
	const root = mkdtempSync(join(tmpdir(), "glob-"));
	writeFileSync(join(root, "a.txt"), "x");
	expect(await applyHostCall({ kind: "glob", pattern: "/Users/**/*.png" }, root)).toBe("");
	expect(await applyHostCall({ kind: "glob", pattern: "~/**/*.png" }, root)).toBe("");
	expect(await applyHostCall({ kind: "glob", pattern: "../**/*" }, root)).toBe("");
	expect(await applyHostCall({ kind: "glob", pattern: "*.txt" }, root)).toBe("a.txt");
});

test("delete removes a jailed file and refuses escape", async () => {
	const root = mkdtempSync(join(tmpdir(), "del-"));
	writeFileSync(join(root, "gone.md"), "bye");
	expect(await applyHostCall({ kind: "delete", path: "gone.md" }, root)).toBe("deleted");
	expect(existsSync(join(root, "gone.md"))).toBe(false);
	expect(await applyHostCall({ kind: "delete", path: "../outside.md" }, root)).toContain(
		OUTSIDE_WORKDIR,
	);
});
