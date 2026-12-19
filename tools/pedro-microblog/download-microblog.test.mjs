import assert from "node:assert/strict";
import { test } from "node:test";
import { downloadTwitter } from "./download-microblog.mjs";

const options = { xProvider: "blipbird", maxPages: 4, twitterMinIntervalMs: 0 };
const now = new Date().toISOString();

function useKey(t, value) {
  const old = process.env.BLIPBIRD_API_KEY;
  process.env.BLIPBIRD_API_KEY = value;
  t.after(() => {
    if (old === undefined) delete process.env.BLIPBIRD_API_KEY;
    else process.env.BLIPBIRD_API_KEY = old;
  });
}

test("the selected host handles profile, paginated search and nested timeline", async t => {
  useKey(t, " fake ");
  const requests = [];
  const responses = [
    { data: { id: "42", createdAt: new Date(Date.now() - 86400000).toISOString() } },
    { tweets: [{ id: "1", text: "first" }], has_next_page: true, next_cursor: "a+b" },
    { tweets: [], has_next_page: false, next_cursor: "" },
    { data: { tweets: [{ id: "2", text: "second" }] } },
  ];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push([new URL(url), init]);
    return Response.json(responses.shift());
  });

  const result = await downloadTwitter(options, now);
  assert.equal(result.complete, true);
  assert.equal(result.posts.length, 2);
  assert.equal(requests.length, 4);
  for (const [url, init] of requests) {
    assert.equal(url.origin, "https://api.blipbird.com");
    assert.equal(init.headers["X-API-Key"], "fake");
    assert.equal(init.redirect, "error");
  }
  assert.equal(requests[0][0].pathname, "/twitter/user/info");
  assert.equal(requests[1][0].pathname, "/twitter/tweet/advanced_search");
  assert.equal(requests[2][0].searchParams.get("cursor"), "a+b");
  assert.equal(requests[3][0].pathname, "/twitter/user/last_tweets");
  assert.equal(requests[3][0].searchParams.get("userId"), "42");
});

test("no fallback to the old token file or implicit paid opt-in", async t => {
  useKey(t, " ");
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  await assert.rejects(downloadTwitter(options, now), /Missing BLIPBIRD_API_KEY/);
  process.env.BLIPBIRD_API_KEY = "fake";
  await assert.rejects(downloadTwitter({ xEnvFile: new URL("./missing.env", import.meta.url) }, now), /ENOENT/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a 200 error envelope cannot mark an archive complete", async t => {
  useKey(t, "fake");
  t.mock.method(globalThis, "fetch", async () => Response.json({ status: "error" }));
  await assert.rejects(downloadTwitter(options, now), /X API error/);
});
