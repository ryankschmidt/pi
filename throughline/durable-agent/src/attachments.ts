// Images a user attaches, prepared for the conversation's model before they are stored: turned upright, converted when
// the format needs it, and shrunk to the model's limits, by the same Pi Durable image processor and the same limits
// the `read` tool uses. An image is stored once and replayed in every later request, so it is stored at the size the
// model takes; the original stays on disk at the path ThroughLine names in the message text.

import type { ImageLimits, ImageProcessor } from "@earendil-works/pi-durable/tools";
import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";

type Part = { readonly type?: unknown; readonly data?: unknown; readonly mimeType?: unknown };

// The two lines this program itself adds to a message's content, each as a text part of its own. They are the
// program's words, not the sender's: Live Ledger leaves them out of the lines it reads as typed (live-ledger.ts).
const resizedNote = (from: { width: number; height: number }, to: { width: number; height: number }) =>
	`[Image: original ${from.width}x${from.height}, shown at ${to.width}x${to.height}. Multiply coordinates by ${(from.width / to.width).toFixed(2)} to map them to the original.]`;
const leftOutNote = (mimeType: string) =>
	`[An attached image (${mimeType}) could not be prepared for the model and was left out of this message. Its file is at the path named above.]`;
const NOTES = [
	/^\[Image: original \d+x\d+, shown at \d+x\d+\. Multiply coordinates by \d+\.\d{2} to map them to the original\.\]$/,
	/^\[An attached image \([^)\n]*\) could not be prepared for the model and was left out of this message\. Its file is at the path named above\.\]$/,
];
/** True when `text` is, whole, one of the lines `prepareAttachedImages` adds to a message. */
export const isAttachmentNote = (text: string): boolean => NOTES.some((note) => note.test(text));

/** The image limits of a model: Pi Durable's defaults overridden by the model's own `inputLimits.images.resize`. */
export function imageLimits(model: { inputLimits?: { images?: { resize?: Partial<ImageLimits> } } } | undefined): ImageLimits {
	const resize = model?.inputLimits?.images?.resize;
	return {
		maxWidth: resize?.maxWidth ?? DEFAULT_IMAGE_LIMITS.maxWidth,
		maxHeight: resize?.maxHeight ?? DEFAULT_IMAGE_LIMITS.maxHeight,
		maxBytes: resize?.maxBytes ?? DEFAULT_IMAGE_LIMITS.maxBytes,
	};
}

/**
 * `content` with every image part prepared to `limits`. A resized image is followed by a line giving both sizes, as
 * `read` reports them; an image that cannot be decoded or made to fit is replaced by a line saying so, because a
 * request carrying it would be refused by the provider on every later turn. Text and other parts are untouched.
 */
export async function prepareAttachedImages(content: unknown, processor: ImageProcessor, limits: ImageLimits): Promise<unknown> {
	if (!Array.isArray(content)) return content;
	const prepared: unknown[] = [];
	for (const part of content as Part[]) {
		if (part?.type !== "image" || typeof part.data !== "string" || typeof part.mimeType !== "string") {
			prepared.push(part);
			continue;
		}
		const image = await processor.prepare(Buffer.from(part.data, "base64"), part.mimeType, limits);
		if (image === undefined) {
			prepared.push({ type: "text", text: leftOutNote(part.mimeType) });
			continue;
		}
		prepared.push({ ...part, data: image.data, mimeType: image.mimeType });
		if (image.resized !== undefined) {
			const { from, to } = image.resized;
			prepared.push({ type: "text", text: resizedNote(from, to) });
		}
	}
	return prepared;
}
