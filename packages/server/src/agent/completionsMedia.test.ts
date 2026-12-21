import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ChatFileContent, ImageContent } from "@thinkrail/contracts";
import {
	buildCompletionsUserContent,
	completionsAttachmentRef,
	completionsFailureText,
	rewriteCompletionsUserMediaToRefs,
	validateCompletionsTurnMedia,
} from "./completionsMedia";

const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function pngImage(): ImageContent {
	return { type: "image", mimeType: "image/png", data: PNG_1X1 };
}

function pdfFile(): ChatFileContent {
	return {
		type: "file",
		filename: "notes.pdf",
		mimeType: "application/pdf",
		data: Buffer.from("%PDF-1.4 test").toString("base64"),
	};
}

test("text-only user content stays a string", () => {
	expect(buildCompletionsUserContent("hello", {})).toBe("hello");
});

test("images become image_url data URL parts", () => {
	expect(buildCompletionsUserContent("what is this?", { images: [pngImage()] })).toEqual([
		{ type: "text", text: "what is this?" },
		{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_1X1}` } },
	]);
});

test("files become file data URL parts", () => {
	const pdf = pdfFile();
	expect(buildCompletionsUserContent("summarize", { files: [pdf] })).toEqual([
		{ type: "text", text: "summarize" },
		{
			type: "file",
			file: { filename: "notes.pdf", file_data: `data:application/pdf;base64,${pdf.data}` },
		},
	]);
});

test("attachment refs are att_ plus the sha256 of the decoded bytes", () => {
	const digest = createHash("sha256").update(Buffer.from(PNG_1X1, "base64")).digest("hex");
	expect(completionsAttachmentRef(PNG_1X1)).toBe(`att_${digest}`);
});

test("hop rewrite replaces data URLs with refs and leaves text", () => {
	const messages: Array<Record<string, unknown>> = [
		{
			role: "user",
			content: buildCompletionsUserContent("look", { images: [pngImage()], files: [pdfFile()] }),
		},
	];
	rewriteCompletionsUserMediaToRefs(messages);
	const content = messages[0]?.content as Array<Record<string, unknown>>;
	expect(content[0]).toEqual({ type: "text", text: "look" });
	expect(content[1]).toEqual({
		type: "virtuai_attachment",
		ref: completionsAttachmentRef(PNG_1X1),
	});
	expect(content[2]).toEqual({
		type: "virtuai_attachment",
		ref: completionsAttachmentRef(pdfFile().data),
	});
	expect(JSON.stringify(content)).not.toContain(PNG_1X1);
});

test("more than three attachments or an oversized file is rejected", () => {
	expect(
		validateCompletionsTurnMedia({
			images: [pngImage(), pngImage(), pngImage(), pngImage()],
		}),
	).toMatch(/3/);
	const huge = Buffer.alloc(10 * 1024 * 1024 + 1, 1).toString("base64");
	expect(
		validateCompletionsTurnMedia({
			files: [{ type: "file", filename: "big.pdf", mimeType: "application/pdf", data: huge }],
		}),
	).toMatch(/10 MB/);
});

test("Completions 400 JSON detail is extracted for the chat error", () => {
	expect(
		completionsFailureText(400, JSON.stringify({ detail: "This model cannot see images." })),
	).toBe("This model cannot see images.");
});
