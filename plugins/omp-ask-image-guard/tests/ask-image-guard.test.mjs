import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const testDir = dirname(fileURLToPath(import.meta.url));
const extensionPath = resolve(testDir, "../extensions/ask-image-guard.ts");

// 1x1 transparent PNG and a minimal JPEG header.
const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

async function loadHandler() {
	const handlers = [];
	const module = await import(pathToFileURL(extensionPath).href);
	module.default({
		on(event, handler) {
			if (event === "tool_call") handlers.push(handler);
		},
	});
	assert.equal(handlers.length, 1);
	return { handler: handlers[0], module };
}

function askCall(html) {
	return { toolName: "ask", toolCallId: "call-1", input: { html } };
}

function srcUrls(html) {
	return [...html.matchAll(/src="([^"]*)"/g)].map(match => match[1]);
}

test("replaces base64 PNG and JPEG data URIs with file:// URLs holding the decoded bytes", async () => {
	const { handler, module } = await loadHandler();
	const html = [
		"<form>",
		`<img alt="png" src="data:image/png;base64,${PNG_BASE64}">`,
		`<p>keep</p><img src='data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}' alt="jpg">`,
		'<label><input type="radio" name="pick" value="a"> A</label>',
		"</form>",
	].join("\n");

	const result = await handler(askCall(html));

	assert.ok(result?.input, "expected a revised input");
	assert.equal(result.block, undefined);
	const urls = srcUrls(result.input.html);
	assert.equal(urls.length, 2);
	for (const url of urls) assert.ok(url.startsWith(pathToFileURL(module.imageDirectory()).href), url);
	assert.ok(urls[0].endsWith(".png"));
	assert.ok(urls[1].endsWith(".jpg"));
	assert.deepEqual(await readFile(fileURLToPath(urls[0])), Buffer.from(PNG_BASE64, "base64"));
	assert.deepEqual(await readFile(fileURLToPath(urls[1])), JPEG_BYTES);
	assert.ok(!result.input.html.includes("base64"));
	assert.ok(result.input.html.includes('<p>keep</p>'));
	assert.ok(result.input.html.includes('alt="jpg"'));
	assert.match(result.additionalContext, /2 base64 PNG\/JPEG/);
});

test("rejects inline svg, svg data URIs and .svg sources with conversion instructions", async () => {
	const { handler } = await loadHandler();
	const forms = [
		'<form><svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg><input name="x"></form>',
		'<form><img src="data:image/svg+xml;base64,PHN2Zy8+"><input name="x"></form>',
		"<form><img src=data:image/svg+xml,%3Csvg%2F%3E><input name=\"x\"></form>",
		'<form><img src="diagram.SVG?v=2"><input name="x"></form>',
		`<form><img src="data:image/png;base64,${PNG_BASE64}"><svg></svg><input name="x"></form>`,
	];

	for (const html of forms) {
		const result = await handler(askCall(html));
		assert.equal(result?.block, true, html);
		assert.match(result.reason, /don't render well in the terminal/);
		assert.match(result.reason, /Convert each SVG to PNG/);
	}
});

test("leaves other tools, file paths, remote URLs and other formats untouched", async () => {
	const { handler } = await loadHandler();
	assert.equal(await handler({ toolName: "bash", input: { command: "<svg>" } }), undefined);
	assert.equal(
		await handler(
			askCall(
				'<form><img src="shot.png"><img src="https://example.com/a.jpg"><img src="data:image/gif;base64,R0lGOD"><img data-src="x.svg"><input name="x"></form>',
			),
		),
		undefined,
	);
});
