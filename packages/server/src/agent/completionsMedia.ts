import { createHash } from "node:crypto";
import {
	type ChatFileContent,
	COMPLETIONS_FILE_MIME_TYPES,
	COMPLETIONS_IMAGE_MIME_TYPES,
	COMPLETIONS_MAX_FILE_BYTES,
	COMPLETIONS_MAX_FILES,
	type ImageContent,
} from "@thinkrail/contracts";

const IMAGE_MIMES = new Set(COMPLETIONS_IMAGE_MIME_TYPES);
const FILE_MIMES = new Set(COMPLETIONS_FILE_MIME_TYPES);

export interface CompletionsTurnMedia {
	images?: ImageContent[] | undefined;
	files?: ChatFileContent[] | undefined;
}

export function completionsAttachmentRef(dataBase64: string): string {
	const digest = createHash("sha256").update(Buffer.from(dataBase64, "base64")).digest("hex");
	return `att_${digest}`;
}

function decodedByteLength(dataBase64: string): number {
	return Buffer.from(dataBase64, "base64").byteLength;
}

export function validateCompletionsTurnMedia(media: CompletionsTurnMedia): string | null {
	const images = media.images ?? [];
	const files = media.files ?? [];
	const count = images.length + files.length;
	if (count === 0) return null;
	if (count > COMPLETIONS_MAX_FILES) {
		return `Attach at most ${COMPLETIONS_MAX_FILES} files per message.`;
	}
	for (const image of images) {
		if (!IMAGE_MIMES.has(image.mimeType)) {
			return `Unsupported attachment type: ${image.mimeType || "unknown"}.`;
		}
		if (decodedByteLength(image.data) > COMPLETIONS_MAX_FILE_BYTES) {
			return "Each attachment must be 10 MB or smaller.";
		}
	}
	for (const file of files) {
		if (!FILE_MIMES.has(file.mimeType) && !IMAGE_MIMES.has(file.mimeType)) {
			return `Unsupported attachment type: ${file.mimeType || file.filename || "unknown"}.`;
		}
		if (decodedByteLength(file.data) > COMPLETIONS_MAX_FILE_BYTES) {
			return `${file.filename || "attachment"}: each attachment must be 10 MB or smaller.`;
		}
	}
	return null;
}

export function buildCompletionsUserContent(
	text: string,
	media: CompletionsTurnMedia,
): string | Array<Record<string, unknown>> {
	const images = media.images ?? [];
	const files = media.files ?? [];
	if (images.length === 0 && files.length === 0) return text;
	const parts: Array<Record<string, unknown>> = [];
	if (text) parts.push({ type: "text", text });
	for (const image of images) {
		parts.push({
			type: "image_url",
			image_url: { url: `data:${image.mimeType};base64,${image.data}` },
		});
	}
	for (const file of files) {
		const mime = file.mimeType || "application/octet-stream";
		if (IMAGE_MIMES.has(mime)) {
			parts.push({
				type: "image_url",
				image_url: { url: `data:${mime};base64,${file.data}` },
			});
			continue;
		}
		parts.push({
			type: "file",
			file: {
				filename: file.filename,
				file_data: `data:${mime};base64,${file.data}`,
			},
		});
	}
	return parts;
}

function dataUrlPayload(url: string): string | null {
	const comma = url.indexOf(",");
	if (!url.startsWith("data:") || comma < 0) return null;
	return url.slice(comma + 1);
}

/** After Completions has seen the bytes once, hops send att_<sha256> refs. */
export function rewriteCompletionsUserMediaToRefs(messages: Array<Record<string, unknown>>): void {
	for (const message of messages) {
		if (message.role !== "user" || !Array.isArray(message.content)) continue;
		message.content = message.content.map((part) => {
			if (typeof part !== "object" || part === null) return part;
			const block = part as Record<string, unknown>;
			if (block.type === "image_url") {
				const raw = block.image_url;
				const url =
					typeof raw === "string"
						? raw
						: typeof raw === "object" && raw !== null && "url" in raw
							? String((raw as { url: unknown }).url ?? "")
							: "";
				const payload = dataUrlPayload(url);
				if (!payload) return part;
				return { type: "virtuai_attachment", ref: completionsAttachmentRef(payload) };
			}
			if (block.type === "file") {
				const file =
					typeof block.file === "object" && block.file !== null
						? (block.file as Record<string, unknown>)
						: {};
				const payload = dataUrlPayload(String(file.file_data ?? ""));
				if (!payload) return part;
				return { type: "virtuai_attachment", ref: completionsAttachmentRef(payload) };
			}
			return part;
		});
	}
}

export function completionsFailureText(status: number, body: string): string | null {
	const trimmed = body.trim();
	if (!trimmed || trimmed.startsWith("<")) return null;
	try {
		const parsed = JSON.parse(trimmed) as { detail?: unknown; error?: unknown };
		if (typeof parsed.detail === "string" && parsed.detail.trim()) return parsed.detail;
		if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error;
		if (
			typeof parsed.error === "object" &&
			parsed.error !== null &&
			"message" in parsed.error &&
			typeof (parsed.error as { message: unknown }).message === "string"
		) {
			return String((parsed.error as { message: string }).message);
		}
	} catch {
		// Fall through to the raw body.
	}
	if (status === 400) return trimmed.slice(0, 500);
	return trimmed.slice(0, 180);
}
