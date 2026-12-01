import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, beforeEach, test } from "node:test";
import { parseHTML } from "linkedom";

// OMP resolves @oh-my-pi/pi-utils/dom to its bundled linkedom-compatible DOM; node tests use linkedom itself.
registerHooks({
	resolve(specifier, context, nextResolve) {
		return nextResolve(specifier === "@oh-my-pi/pi-utils/dom" ? "linkedom" : specifier, context);
	},
});

const testDir = dirname(fileURLToPath(import.meta.url));
const { default: askImageGuard, imageDirectory, SVG_REJECTION } = await import(
	pathToFileURL(resolve(testDir, "../extensions/ask-image-guard.ts")).href
);

// 1x1 transparent PNG and a minimal JPEG.
const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const PNG_URI = `data:image/png;base64,${PNG_BASE64}`;

// os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows.
const TMP_VARIABLES = ["TMPDIR", "TEMP", "TMP"];
const originalTmp = Object.fromEntries(TMP_VARIABLES.map(name => [name, process.env[name]]));
const scratchRoot = await mkdtemp(join(tmpdir(), "ask-image-guard-test-"));
const posix = process.getuid !== undefined;
let handler;

beforeEach(async () => {
	const isolated = await mkdtemp(join(scratchRoot, "tmp-"));
	for (const name of TMP_VARIABLES) process.env[name] = isolated;
	const handlers = [];
	askImageGuard({
		on(event, registered) {
			if (event === "tool_call") handlers.push(registered);
		},
	});
	assert.equal(handlers.length, 1);
	handler = handlers[0];
});

after(async () => {
	for (const name of TMP_VARIABLES) {
		if (originalTmp[name] === undefined) delete process.env[name];
		else process.env[name] = originalTmp[name];
	}
	await rm(scratchRoot, { recursive: true, force: true });
});

function ask(html) {
	return handler({ toolName: "ask", toolCallId: "call-1", input: { html } });
}

function images(html) {
	return [...parseHTML(html).document.querySelectorAll("img")].map(img => ({
		src: img.getAttribute("src"),
		alt: img.getAttribute("alt"),
	}));
}

async function writtenFiles() {
	return readdir(imageDirectory()).catch(() => []);
}

test("moves base64 PNG and JPEG pictures into private content-addressed files", async () => {
	const html = [
		"<form>",
		`<img alt="png" src="${PNG_URI}">`,
		`<p>keep</p><img src='data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}' alt="a > b">`,
		`<img alt="again" src="${PNG_URI}">`,
		'<label><input type="radio" name="pick" value="a"> A</label>',
		"</form>",
	].join("\n");

	const result = await ask(html);

	assert.equal(result.block, undefined);
	const rewritten = images(result.input.html);
	assert.deepEqual(
		rewritten.map(image => image.alt),
		["png", "a > b", "again"],
	);
	assert.equal(rewritten[0].src, rewritten[2].src);
	assert.match(rewritten[0].src, /^file:\/\/.*\.png$/);
	assert.match(rewritten[1].src, /^file:\/\/.*\.jpg$/);
	assert.deepEqual(await readFile(fileURLToPath(rewritten[0].src)), PNG_BYTES);
	assert.deepEqual(await readFile(fileURLToPath(rewritten[1].src)), JPEG_BYTES);
	assert.equal((await writtenFiles()).length, 2, "no temp files left behind");
	if (posix) {
		assert.equal((await stat(imageDirectory())).mode & 0o777, 0o700);
		assert.equal((await stat(fileURLToPath(rewritten[0].src))).mode & 0o777, 0o600);
	}
	assert.ok(result.input.html.includes("<p>keep</p>"));
	assert.ok(result.input.html.includes('name="pick"'));
	assert.match(result.additionalContext, /Moved 3 embedded PNG\/JPEG/);
});

test("decodes percent-encoded payloads and ignores URL fragments", async () => {
	const escaped = PNG_BASE64.replaceAll("+", "%2B").replaceAll("/", "%2F").replaceAll("=", "%3D");
	const percent = [...JPEG_BYTES].map(byte => `%${byte.toString(16).padStart(2, "0")}`).join("");
	const result = await ask(
		`<form><img src="data:image/png;base64,${escaped}#frag"><img src="data:image/jpeg,${percent}"><input name="x"></form>`,
	);

	const [png, jpeg] = images(result.input.html);
	assert.deepEqual(await readFile(fileURLToPath(png.src)), PNG_BYTES);
	assert.deepEqual(await readFile(fileURLToPath(jpeg.src)), JPEG_BYTES);
});

test("wraps form-less HTML in a form so OMP parses the rewrite the same way", async () => {
	const result = await ask(`<p>pick</p><img src="${PNG_URI}"><input name="x">`);

	assert.match(result.input.html, /^<form><p>pick<\/p><img src="file:\/\/[^"]+\.png"><input name="x"><\/form>$/);
});

test("unwraps a full form-less document from <body> without nesting the doctype", async () => {
	const result = await ask(
		`<!DOCTYPE html><html><head><title>t</title></head><body><p>pick</p><img src="${PNG_URI}"><input name="x"></body></html>`,
	);

	assert.match(result.input.html, /^<form><p>pick<\/p><img src="file:\/\/[^"]+\.png"><input name="x"><\/form>$/);
});

test("reuses an existing content-addressed file instead of rewriting it", async () => {
	const first = images((await ask(`<form><img src="${PNG_URI}"><input name="x"></form>`)).input.html)[0].src;
	const before = await stat(fileURLToPath(first));
	const second = images((await ask(`<form><img src="${PNG_URI}"><input name="x"></form>`)).input.html)[0].src;

	assert.equal(second, first);
	assert.equal((await stat(fileURLToPath(second))).ino, before.ino);
});

test("refuses an image directory that is a symlink or open to other users, writing nothing", { skip: !posix }, async () => {
	const target = await mkdtemp(join(scratchRoot, "elsewhere-"));
	await symlink(target, imageDirectory());
	await assert.rejects(ask(`<form><img src="${PNG_URI}"><input name="x"></form>`), /not a directory/);
	assert.deepEqual(await readdir(target), []);

	await rm(imageDirectory());
	await mkdir(imageDirectory());
	await chmod(imageDirectory(), 0o755);
	await assert.rejects(ask(`<form><img src="${PNG_URI}"><input name="x"></form>`), /must be a private directory/);
	assert.deepEqual(await writtenFiles(), []);
});

test("blocks SVG pictures with instructions to convert them to PNG, before writing anything", async () => {
	const forms = [
		'<form><svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg><input name="x"></form>',
		'<form><img src="data:image/svg+xml;base64,PHN2Zy8+"><input name="x"></form>',
		'<form><img src=data:image/svg+xml,%3Csvg%2F%3E><input name="x"></form>',
		'<form><img alt="a > b" src="diagram.SVG?v=2"><input name="x"></form>',
		'<form><img src="diagram.svgz"><input name="x"></form>',
		`<form><img src="${PNG_URI}"><svg></svg><input name="x"></form>`,
	];

	for (const html of forms) {
		const result = await ask(html);
		assert.equal(result?.block, true, html);
		assert.equal(result.reason, SVG_REJECTION);
	}
	assert.match(SVG_REJECTION, /don't render well in the terminal.*Convert each SVG to PNG/);
	assert.deepEqual(await writtenFiles(), []);
});

test("leaves text that only mentions SVG or data URIs alone", async () => {
	const html = [
		"<form><!-- converted from <svg> -->",
		`<input name="x" placeholder="<svg>"><img alt="src='a.svg' ${PNG_URI}" src="shot.png">`,
		"</form>",
	].join("");

	assert.equal(await ask(html), undefined);
	assert.deepEqual(await writtenFiles(), []);
});

test("passes through other tools, remote and file pictures, other formats, and malformed payloads", async () => {
	assert.equal(await handler({ toolName: "bash", input: { command: "<svg>" } }), undefined);
	assert.equal(await handler({ toolName: "ask", input: undefined }), undefined);
	const untouched = [
		'<img src="https://example.com/a.jpg">',
		'<img src="data:image/gif;base64,R0lGOD">',
		'<img src="data:image/png;base64,">',
		'<img src="data:image/png;base64,!!!">',
		'<img src="data:image/png;base64,AA=">',
		'<img src="data:image/png;base64,AAAA==">',
		'<img src="data:image/png;base64,AAAAA==">',
		'<img src="data:image/png;base64,AAAA%A0AAAA">',
		'<img src="data:constructor,hello">',
		'<img src="data:__proto__,hello">',
	];
	assert.equal(await ask(`<form>${untouched.join("")}<input name="x"></form>`), undefined);
	assert.deepEqual(await writtenFiles(), []);
});
