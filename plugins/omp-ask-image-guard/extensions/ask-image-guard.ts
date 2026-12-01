import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Document, type Element, parseHTML } from "@oh-my-pi/pi-utils/dom";

// A Map, not an object literal: the key is an untrusted MIME type such as "constructor".
const RASTER_EXTENSIONS: ReadonlyMap<string, string> = new Map([
	["image/png", "png"],
	["image/jpeg", "jpg"],
	["image/jpg", "jpg"],
]);
const SVG_PATH = /\.svgz?$/i;
const BASE64_PAYLOAD = /^[A-Za-z0-9+/]*={0,2}$/;
const HEX_PAIR = /^[0-9a-f]{2}$/i;

export const SVG_REJECTION = [
	"The ask form embeds SVG, and SVG pictures don't render well in the terminal.",
	"Convert each SVG to PNG first (for example `rsvg-convert -w 1200 in.svg -o out.png`, `resvg in.svg out.png`, or `magick in.svg out.png`;",
	"save inline <svg> markup or a data:image/svg+xml payload to a .svg file before converting),",
	"then reference the PNG by file path in <img src> and call ask again.",
].join(" ");

type PayloadEncoding = "base64" | "percent";

interface DataUri {
	mime: string;
	encoding: PayloadEncoding;
	payload: string;
}

interface RasterImage {
	element: Element;
	bytes: Buffer;
	extension: string;
}

/** Per-user directory: a shared /tmp path would let another account pre-create it or read the pictures. */
export function imageDirectory(): string {
	const uid = process.getuid?.();
	return join(tmpdir(), uid === undefined ? "omp-ask-images" : `omp-ask-images-${uid}`);
}

export default function askImageGuard(api: ExtensionAPI): void {
	api.on("tool_call", async event => {
		if (event.toolName !== "ask") return;

		const html = event.input?.html;
		if (typeof html !== "string") return;

		// Same parser and root as OMP's parseHtmlForm, so the guard sees exactly the pictures the form draws.
		const { document } = parseHTML(html);
		const root: Document | Element = document.querySelector("form") ?? document;
		const images = [...root.querySelectorAll("img")];
		if (root.querySelector("svg") || images.some(isSvgImage)) return { block: true, reason: SVG_REJECTION };

		const rasters = images.flatMap(rasterImage);
		if (rasters.length === 0) return;

		const urls = await writeImages(rasters);
		rasters.forEach((image, index) => image.element.setAttribute("src", urls[index] ?? ""));

		return {
			input: { ...event.input, html: serializeForm(document) },
			additionalContext: `Moved ${rasters.length} embedded PNG/JPEG picture(s) out of the ask form into file:// paths under ${imageDirectory()}. Reference image files by path in <img src> instead of embedding data: URIs.`,
		};
	});
}

function isSvgImage(image: Element): boolean {
	const src = image.getAttribute("src")?.trim();
	if (!src) return false;

	const dataUri = parseDataUri(src);
	if (dataUri) return dataUri.mime === "image/svg+xml";

	return SVG_PATH.test(src.split(/[?#]/, 1)[0] ?? "");
}

function rasterImage(element: Element): RasterImage[] {
	const dataUri = parseDataUri(element.getAttribute("src")?.trim() ?? "");
	if (!dataUri) return [];

	const extension = RASTER_EXTENSIONS.get(dataUri.mime);
	if (!extension) return [];

	const bytes = decodePayload(dataUri);
	if (!bytes || bytes.length === 0) return [];

	return [{ element, bytes, extension }];
}

function parseDataUri(src: string): DataUri | undefined {
	if (!/^data:/i.test(src)) return undefined;

	const comma = src.indexOf(",");
	if (comma < 0) return undefined;

	const params = src
		.slice(5, comma)
		.split(";")
		.map(part => part.trim().toLowerCase());
	const fragment = src.indexOf("#", comma);
	return {
		mime: params[0] ?? "",
		encoding: params.slice(1).includes("base64") ? "base64" : "percent",
		payload: src.slice(comma + 1, fragment < 0 ? undefined : fragment),
	};
}

/** Returns undefined for a malformed payload so the picture is left for OMP to report. */
function decodePayload({ encoding, payload }: DataUri): Buffer | undefined {
	if (encoding === "percent") return percentDecode(payload);

	const text = (payload.includes("%") ? percentDecode(payload).toString("latin1") : payload).replace(/\s+/g, "");
	if (text.length % 4 === 1 || !BASE64_PAYLOAD.test(text)) return undefined;
	return Buffer.from(text, "base64");
}

function percentDecode(payload: string): Buffer {
	const bytes = Buffer.allocUnsafe(Buffer.byteLength(payload, "utf8"));
	let length = 0;
	let start = 0;
	for (let index = payload.indexOf("%"); index >= 0; index = payload.indexOf("%", index + 1)) {
		const hex = payload.slice(index + 1, index + 3);
		if (!HEX_PAIR.test(hex)) continue;

		length += bytes.write(payload.slice(start, index), length, "utf8");
		bytes[length] = Number.parseInt(hex, 16);
		length += 1;
		start = index + 3;
		index += 2;
	}
	length += bytes.write(payload.slice(start), length, "utf8");
	return bytes.subarray(0, length);
}

async function writeImages(images: readonly RasterImage[]): Promise<string[]> {
	const directory = imageDirectory();
	await ensurePrivateDirectory(directory);

	const writes = new Map<string, Promise<string>>();
	return Promise.all(
		images.map(image => {
			const name = `${createHash("sha256").update(image.bytes).digest("hex").slice(0, 32)}.${image.extension}`;
			const pending = writes.get(name) ?? writeImage(join(directory, name), image.bytes);
			writes.set(name, pending);
			return pending;
		}),
	);
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
	await mkdir(directory, { recursive: true, mode: 0o700 });

	const stats = await lstat(directory);
	if (!stats.isDirectory()) throw new Error(`${directory} is not a directory`);

	const uid = process.getuid?.();
	if (uid === undefined) return;
	if (stats.uid !== uid || (stats.mode & 0o077) !== 0) {
		throw new Error(`${directory} must be a private directory owned by uid ${uid}`);
	}
}

/** Write a sibling temp file and rename it into place, so a reader never sees a truncated picture. */
async function writeImage(path: string, bytes: Buffer): Promise<string> {
	const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
	return pathToFileURL(path).href;
}

/** OMP reads only the first <form>; wrap form-less HTML in one so the output parses the same way. */
function serializeForm(document: Document): string {
	const form = document.querySelector("form");
	if (form) return form.outerHTML;

	const wrapper = document.createElement("form");
	wrapper.append(...document.childNodes);
	return wrapper.outerHTML;
}
