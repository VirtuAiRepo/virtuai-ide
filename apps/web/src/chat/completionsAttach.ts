import {
	type ChatFileContent,
	COMPLETIONS_ACCEPT_ATTR,
	COMPLETIONS_FILE_MIME_TYPES,
	COMPLETIONS_IMAGE_MIME_TYPES,
	COMPLETIONS_MAX_FILE_BYTES,
	COMPLETIONS_MAX_FILES,
	COMPLETIONS_MIME_BY_EXTENSION,
	type ImageContent,
} from "@thinkrail/contracts";
import type { ChatAttachment } from "./types";

export { COMPLETIONS_ACCEPT_ATTR, COMPLETIONS_MAX_FILE_BYTES, COMPLETIONS_MAX_FILES };

const IMAGE_MIMES = new Set(COMPLETIONS_IMAGE_MIME_TYPES);
const FILE_MIMES = new Set(COMPLETIONS_FILE_MIME_TYPES);

export type AttachKind = "image" | "file";

export type AttachClassification =
	| { ok: true; kind: AttachKind; mimeType: string }
	| { ok: false; reason: "unsupported" | "tooLarge" };

function extensionOf(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

export function resolveAttachMime(file: { name: string; type: string }): string {
	const typed = file.type.trim().toLowerCase();
	if (typed && (IMAGE_MIMES.has(typed) || FILE_MIMES.has(typed) || typed.startsWith("image/"))) {
		return typed;
	}
	return COMPLETIONS_MIME_BY_EXTENSION[extensionOf(file.name)] ?? typed;
}

export function classifyAttachFile(file: {
	name: string;
	type: string;
	size: number;
}): AttachClassification {
	const mimeType = resolveAttachMime(file);
	if (file.size > COMPLETIONS_MAX_FILE_BYTES) return { ok: false, reason: "tooLarge" };
	if (IMAGE_MIMES.has(mimeType) || mimeType.startsWith("image/")) {
		return { ok: true, kind: "image", mimeType };
	}
	if (FILE_MIMES.has(mimeType)) return { ok: true, kind: "file", mimeType };
	return { ok: false, reason: "unsupported" };
}

export function validateAttachBatch(
	existing: readonly unknown[],
	incoming: ReadonlyArray<{ name: string; type: string; size: number }>,
): { ok: true } | { ok: false; reason: "tooMany" } {
	if (existing.length + incoming.length > COMPLETIONS_MAX_FILES) {
		return { ok: false, reason: "tooMany" };
	}
	return { ok: true };
}

export function fileToBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(reader.error ?? new Error("failed to read file"));
		reader.onload = () => {
			const result = String(reader.result ?? "");
			const comma = result.indexOf(",");
			resolve(comma >= 0 ? result.slice(comma + 1) : result);
		};
		reader.readAsDataURL(file);
	});
}

export function splitChatAttachments(attachments: readonly ChatAttachment[]): {
	images: ImageContent[];
	files: ChatFileContent[];
} {
	const images: ImageContent[] = [];
	const files: ChatFileContent[] = [];
	for (const attachment of attachments) {
		if (attachment.content.type === "image") images.push(attachment.content);
		else if (attachment.content.type === "file") files.push(attachment.content);
	}
	return { images, files };
}
