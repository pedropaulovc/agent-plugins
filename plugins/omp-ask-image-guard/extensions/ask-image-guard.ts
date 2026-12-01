import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const IMG_TAG = /<img\b[^>]*>/gi;
const SRC_ATTR = /(\s)src(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const INLINE_SVG = /<svg[\s>/]/i;
const RASTER_EXTENSIONS: Readonly<Record<string, string>> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
};

export const SVG_REJECTION = [
	"The ask form embeds SVG, and SVG pictures don't render well in the terminal.",
	"Convert each SVG to PNG first (for example `rsvg-convert -w 1200 in.svg -o out.png`, `resvg in.svg out.png`, or `magick in.svg out.png`;",
	"save inline <svg> markup or a data:image/svg+xml payload to a .svg file before converting),",
	"then reference the PNG by file path in <img src> and call ask again.",
].join(" ");

interface DataUri {
	mime: string;
	bytes: Buffer;
}

export function imageDirectory(): string {
	return join(tmpdir(), "omp-ask-images");
}

export default function askImageGuard(api: ExtensionAPI): void {
	api.on("tool_call", async event => {
		if (event.toolName !== "ask") return;

		const html = event.input.html;
		if (typeof html !== "string") return;
		if (embedsSvg(html)) return { block: true, reason: SVG_REJECTION };

		const { html: rewritten, count } = await externalizeRasterImages(html);
		if (count === 0) return;

		return {
			input: { ...event.input, html: rewritten },
			additionalContext: `Moved ${count} base64 PNG/JPEG picture(s) out of the ask form into file:// paths under ${imageDirectory()}. Reference image files by path in <img src> instead of embedding data: URIs.`,
		};
	});
}

function embedsSvg(html: string): boolean {
	if (INLINE_SVG.test(html)) return true;

	for (const tag of html.match(IMG_TAG) ?? []) {
		const src = srcOf(tag);
		if (src !== undefined && isSvgSource(src)) return true;
	}
	return false;
}

function isSvgSource(src: string): boolean {
	const dataUri = parseDataUriHeader(src);
	if (dataUri) return dataUri.mime === "image/svg+xml";

	const path = src.trim().split(/[?#]/, 1)[0] ?? "";
	return path.toLowerCase().endsWith(".svg");
}

async function externalizeRasterImages(html: string): Promise<{ html: string; count: number }> {
	let count = 0;
	let rewritten = "";
	let cursor = 0;

	for (const match of html.matchAll(IMG_TAG)) {
		const tag = match[0];
		const start = match.index ?? 0;
		const replacement = await externalizeTag(tag);
		if (replacement === undefined) continue;

		rewritten += html.slice(cursor, start) + replacement;
		cursor = start + tag.length;
		count += 1;
	}

	return { html: rewritten + html.slice(cursor), count };
}

async function externalizeTag(tag: string): Promise<string | undefined> {
	const src = SRC_ATTR.exec(tag);
	if (!src) return undefined;

	const value = src[3] ?? src[4] ?? src[5] ?? "";
	const dataUri = decodeDataUri(value);
	if (!dataUri) return undefined;

	const extension = RASTER_EXTENSIONS[dataUri.mime];
	if (!extension) return undefined;

	const url = await writeImage(dataUri.bytes, extension);
	const index = src.index;
	return `${tag.slice(0, index)}${src[1]}src${src[2]}"${url}"${tag.slice(index + src[0].length)}`;
}

async function writeImage(bytes: Buffer, extension: string): Promise<string> {
	const directory = imageDirectory();
	const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
	const path = join(directory, `${hash}.${extension}`);
	await mkdir(directory, { recursive: true });
	await writeFile(path, bytes);
	return pathToFileURL(path).href;
}

function srcOf(tag: string): string | undefined {
	const src = SRC_ATTR.exec(tag);
	if (!src) return undefined;
	return src[3] ?? src[4] ?? src[5];
}

function parseDataUriHeader(src: string): { mime: string; base64: boolean; payloadStart: number } | undefined {
	const trimmed = src.trimStart();
	if (!/^data:/i.test(trimmed)) return undefined;

	const comma = trimmed.indexOf(",");
	if (comma < 0) return undefined;

	const params = trimmed.slice(5, comma).split(";").map(part => part.trim().toLowerCase());
	return {
		mime: params[0] ?? "",
		base64: params.slice(1).includes("base64"),
		payloadStart: src.length - trimmed.length + comma + 1,
	};
}

function decodeDataUri(src: string): DataUri | undefined {
	const header = parseDataUriHeader(src);
	if (!header) return undefined;

	const payload = src.slice(header.payloadStart).trim();
	if (header.base64) return { mime: header.mime, bytes: Buffer.from(payload.replace(/\s+/g, ""), "base64") };
	return { mime: header.mime, bytes: percentDecode(payload) };
}

function percentDecode(payload: string): Buffer {
	const parts = payload.split(/(%[0-9a-f]{2})/i);
	return Buffer.concat(
		parts.map(part =>
			/^%[0-9a-f]{2}$/i.test(part) ? Buffer.from([Number.parseInt(part.slice(1), 16)]) : Buffer.from(part, "utf8"),
		),
	);
}
