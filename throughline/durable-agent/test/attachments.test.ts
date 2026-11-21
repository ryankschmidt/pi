import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import { imageLimits, isAttachmentNote, prepareAttachedImages } from "../src/attachments.ts";

/** A real PNG of one flat colour, `width` by `height` pixels. */
function png(width: number, height: number): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const sum = Buffer.alloc(4);
		sum.writeUInt32BE(crc32(body) >>> 0);
		return Buffer.concat([length, body, sum]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8); // 8 bits per channel, RGB
	const row = Buffer.alloc(1 + width * 3, 0x7f);
	row[0] = 0;
	const pixels = Buffer.concat(Array.from({ length: height }, () => row));
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(pixels)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
const size = (base64: string) => {
	const bytes = Buffer.from(base64, "base64");
	return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
};

test("an attached image over the model's limits is stored at the size the model takes, with a line giving both sizes; one within them keeps its size; text is untouched", async () => {
	const processor = await createNodePhotonImages({ worker: false });
	const large = png(3000, 1500).toString("base64");
	const small = png(40, 30).toString("base64");
	const content = [
		{ type: "text", text: "look [Attachment: a.png at /tmp/a.png]" },
		{ type: "image", data: large, mimeType: "image/png" },
		{ type: "image", data: small, mimeType: "image/png" },
	];
	const prepared = (await prepareAttachedImages(content, processor, DEFAULT_IMAGE_LIMITS)) as { type: string; text?: string; data?: string; mimeType?: string }[];
	assert.deepEqual(prepared.map((part) => part.type), ["text", "image", "text", "image"]);
	assert.equal(prepared[0]?.text, "look [Attachment: a.png at /tmp/a.png]");
	assert.deepEqual(size(prepared[1]!.data!), { width: 2000, height: 1000 });
	assert.equal(prepared[2]?.text, "[Image: original 3000x1500, shown at 2000x1000. Multiply coordinates by 1.50 to map them to the original.]");
	assert.deepEqual(size(prepared[3]!.data!), { width: 40, height: 30 });
	// The line is the program's, not the sender's, and is told apart from text a sender typed.
	assert.deepEqual(prepared.filter((part) => part.type === "text").map((part) => isAttachmentNote(part.text!)), [false, true]);
});

test("an image that cannot be decoded is left out with a line saying so; a plain text message passes through as it is", async () => {
	const processor = await createNodePhotonImages({ worker: false });
	const prepared = (await prepareAttachedImages([{ type: "image", data: "AAAA", mimeType: "image/png" }], processor, DEFAULT_IMAGE_LIMITS)) as { type: string; text?: string }[];
	assert.equal(prepared.length, 1);
	assert.equal(prepared[0]?.type, "text");
	assert.match(prepared[0]!.text!, /could not be prepared for the model and was left out/);
	assert.equal(isAttachmentNote(prepared[0]!.text!), true);
	assert.equal(await prepareAttachedImages("just text", processor, DEFAULT_IMAGE_LIMITS), "just text");
});

test("a model's own image limits override Pi Durable's defaults, field by field", () => {
	assert.deepEqual(imageLimits(undefined), DEFAULT_IMAGE_LIMITS);
	assert.deepEqual(imageLimits({ inputLimits: { images: { resize: { maxWidth: 1024 } } } }), { ...DEFAULT_IMAGE_LIMITS, maxWidth: 1024 });
});
