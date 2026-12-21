import { describe, expect, test } from "bun:test";
import {
	COMPLETIONS_ACCEPT_ATTR,
	COMPLETIONS_MAX_FILE_BYTES,
	COMPLETIONS_MAX_FILES,
} from "@thinkrail/contracts";
import { classifyAttachFile, validateAttachBatch } from "./completionsAttach";

describe("completions attach catalog", () => {
	test("accept attr matches the web-chat MIME set", () => {
		expect(COMPLETIONS_ACCEPT_ATTR).toBe(
			".jpg,.jpeg,.png,.gif,.webp,.pdf,.txt,.csv,.md,.docx,.xlsx,.pptx",
		);
		expect(COMPLETIONS_MAX_FILES).toBe(3);
		expect(COMPLETIONS_MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
	});

	test("classifies web-chat MIME types and rejects others", () => {
		expect(classifyAttachFile({ name: "a.png", type: "image/png", size: 12 })).toEqual({
			ok: true,
			kind: "image",
			mimeType: "image/png",
		});
		expect(classifyAttachFile({ name: "notes.pdf", type: "application/pdf", size: 12 })).toEqual({
			ok: true,
			kind: "file",
			mimeType: "application/pdf",
		});
		expect(
			classifyAttachFile({
				name: "sheet.xlsx",
				type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
				size: 12,
			}),
		).toMatchObject({ ok: true, kind: "file" });
		expect(classifyAttachFile({ name: "clip.mp3", type: "audio/mpeg", size: 12 }).ok).toBe(false);
		expect(classifyAttachFile({ name: "archive.zip", type: "application/zip", size: 12 }).ok).toBe(
			false,
		);
	});

	test("keeps image decode for types the composer can re-encode", () => {
		expect(classifyAttachFile({ name: "shot.bmp", type: "image/bmp", size: 12 })).toEqual({
			ok: true,
			kind: "image",
			mimeType: "image/bmp",
		});
	});

	test("guesses MIME from the filename when the browser leaves type empty", () => {
		expect(classifyAttachFile({ name: "scan.PDF", type: "", size: 12 })).toEqual({
			ok: true,
			kind: "file",
			mimeType: "application/pdf",
		});
	});

	test("rejects a batch over 3 files or a file over 10 MB", () => {
		const pdf = { name: "a.pdf", type: "application/pdf", size: 12 };
		expect(validateAttachBatch([pdf, pdf, pdf], [pdf]).ok).toBe(false);
		expect(
			classifyAttachFile({
				name: "big.pdf",
				type: "application/pdf",
				size: 10 * 1024 * 1024 + 1,
			}),
		).toEqual({ ok: false, reason: "tooLarge" });
		expect(validateAttachBatch([pdf], [pdf, pdf]).ok).toBe(true);
	});
});
