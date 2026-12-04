// Run with: node scripts/test_blog_subscribe.mjs. Exercises netlify/functions/blog-subscribe.mjs with fetch stubbed (no Resend calls go out).
import assert from "node:assert/strict";
const fn = await import(new URL("../netlify/functions/blog-subscribe.mjs", import.meta.url));
process.env.RESEND_API_KEY = "re_test";
process.env.BLOG_CONFIRM_SECRET = "test-secret-test-secret-test-secret";
let calls = [];
globalThis.fetch = async (url, init) => { calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body), headers: init.headers }); return new Response("{}", { status: 200 }); };
const post = (fields, headers = {}) => fn.default(new Request("https://evil.example/api/blog-subscribe", { method: "POST", body: new URLSearchParams(fields), headers: { Accept: "application/json", ...headers } }));
const ok = (name) => console.log("ok -", name);

// Config: path and per-IP rate limit.
assert.equal(fn.config.path, "/api/blog-subscribe");
assert.deepEqual(fn.config.rateLimit, { windowLimit: 5, windowSize: 60, aggregateBy: ["ip", "domain"] });
ok("config has the path and a per-IP rate limit");

// Sign-up sends one confirmation email and touches no contact or segment.
calls = [];
let r = await post({ email: "Learner@Example.com", lang: "nl" });
assert.equal(r.status, 200);
assert.equal(calls.length, 1);
assert.equal(calls[0].url, "https://api.resend.com/emails");
assert.deepEqual(calls[0].body.to, ["learner@example.com"]);
assert.equal(calls[0].body.subject, "Bevestig je aanmelding");
assert.match(calls[0].headers["Idempotency-Key"], /^blog-confirm\//);
const link = new URL(calls[0].body.text.match(/https:\/\/\S+/)[0]);
assert.equal(link.origin, "https://mandarinhero.app"); // not the request's host (evil.example)
ok("sign-up sends one NL confirmation email, link on mandarinhero.app, no contact created");

// Opening the link shows a button and subscribes nobody.
calls = [];
r = await fn.default(new Request(link));
let html = await r.text();
assert.equal(r.status, 200);
assert.equal(calls.length, 0);
assert.match(html, /<form method="POST"/);
assert.match(html, /learner@example\.com/);
assert.equal(r.headers.get("referrer-policy"), "no-referrer");
ok("opening the link shows a Confirm button, subscribes nobody (mail scanners)");

// Pressing the button subscribes to the NL segment.
const fields = Object.fromEntries(link.searchParams);
r = await post(fields);
html = await r.text();
assert.match(html, /Je bent aangemeld/);
assert.deepEqual(calls.map((c) => c.method + " " + new URL(c.url).pathname.split("/")[1]), ["POST contacts", "POST contacts", "PATCH contacts"]);
assert.deepEqual(calls[0].body.segments, [{ id: "77fcc81a-e0df-4274-b309-b446be163a5d" }]);
ok("confirming adds the address to the Dutch segment");

// Tampered, re-targeted or expired links do nothing.
for (const [name, change] of [
  ["another address", { email: "victim@example.com" }],
  ["another language", { lang: "en" }],
  ["a later expiry", { expires: String(Number(fields.expires) + 1) }],
  ["no signature", { sig: "" }],
  ["an expired link", null],
]) {
  calls = [];
  let f = { ...fields, ...change };
  if (!change) {
    const { createHmac } = await import("node:crypto");
    const expires = String(Date.now() - 1000);
    f = { ...fields, expires, sig: createHmac("sha256", process.env.BLOG_CONFIRM_SECRET).update(`${fields.email}\n${fields.lang}\n${expires}`).digest("base64url") };
  }
  r = await post(f);
  assert.match(await r.text(), /verlopen|expired/);
  r = await fn.default(new Request(`https://mandarinhero.app/api/blog-subscribe?${new URLSearchParams(f)}`));
  assert.match(await r.text(), /verlopen|expired/);
  assert.equal(calls.length, 0);
  ok(`a link with ${name} subscribes nobody`);
}

// Honeypot, invalid email, unparsable body, other methods, no secret.
calls = [];
r = await post({ email: "bot@example.com", company: "x" });
assert.equal(r.status, 200); assert.equal(calls.length, 0); ok("honeypot: pretends ok, sends nothing");
r = await post({ email: "not-an-email" });
assert.equal(r.status, 400); assert.equal(calls.length, 0); ok("invalid email: 400, sends nothing");
r = await fn.default(new Request("https://mandarinhero.app/api/blog-subscribe", { method: "POST", body: "%%%{", headers: { "Content-Type": "multipart/form-data; boundary=x" } }));
assert.equal(r.status, 400); ok("a body that won't parse: 400, not a crash");
r = await fn.default(new Request("https://mandarinhero.app/api/blog-subscribe", { method: "PUT" }));
assert.equal(r.status, 405); ok("PUT: 405");
delete process.env.BLOG_CONFIRM_SECRET;
r = await post({ email: "a@example.com" });
assert.equal(r.status, 502); assert.equal(calls.length, 0); ok("without BLOG_CONFIRM_SECRET: 502, sends nothing");
r = await fn.default(new Request(link));
assert.match(await r.text(), /verlopen/); ok("without BLOG_CONFIRM_SECRET a link is refused");

// A plain form post (no JS) is sent back to the page.
process.env.BLOG_CONFIRM_SECRET = "test-secret-test-secret-test-secret";
r = await fn.default(new Request("https://mandarinhero.app/api/blog-subscribe", { method: "POST", body: new URLSearchParams({ email: "a@example.com" }), headers: { Referer: "https://mandarinhero.app/blog/some-post/" } }));
assert.equal(r.status, 303); assert.equal(r.headers.get("location"), "https://mandarinhero.app/blog/some-post/#subscribed"); ok("no-JS post: back to the page at #subscribed");
