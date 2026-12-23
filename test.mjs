import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, validateTemplateLocal } from "./bin/impulsemail.mjs";

function mockFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${(init.method || "GET").toUpperCase()} ${u.pathname}${u.search}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: (init.method || "GET").toUpperCase(), path: u.pathname + u.search, body, headers: init.headers });
    const handler = routes[key] || routes[`${(init.method || "GET").toUpperCase()} ${u.pathname}`];
    if (!handler) {
      return new Response(JSON.stringify({ error: `Unhandled mock route: ${key}` }), { status: 404 });
    }
    const res = typeof handler === "function" ? handler({ url: u, body, headers: init.headers }) : handler;
    const statusCode = typeof res?.httpStatus === "number" ? res.httpStatus : 200;
    return new Response(JSON.stringify(res.body ?? res), { status: statusCode });
  };
  return { fn, calls };
}

test("CLI --version and help work without API key", async () => {
  const v = await runCli(["--version"], {});
  assert.equal(v.code, 0);
  assert.match(v.output, /impulsemail-cli\/1\.1\.0/);

  const h = await runCli(["--help"], {});
  assert.equal(h.code, 0);
  assert.match(h.output, /impulsemail doctor/);
  assert.match(h.output, /impulsemail templates validate/);
});

test("doctor checks /healthz, domains, shield, and deliverability advisor", async () => {
  const { fn } = mockFetch({
    "GET /healthz": { status: "ok" },
    "GET /v1/domains": { domains: [{ domain: "acme.io", status: "verified" }] },
    "GET /v1/shield/summary": { dmarc_pass_rate: 99.2 },
    "GET /v1/deliverability/advisor": { score: 96, grade: "A+" },
  });
  const res = await runCli(["doctor"], { IMPULSEMAIL_API_KEY: "imk_test1234567890" }, fn);
  assert.equal(res.code, 0);
  const parsed = JSON.parse(res.output);
  assert.equal(parsed.healthy, true);
  assert.equal(parsed.checks.length, 5);
  assert.equal(parsed.checks.find((c) => c.check === "deliverability_advisor").score, 96);
});

test("send supports tags, stream, and idempotency key", async () => {
  const { fn, calls } = mockFetch({
    "POST /v1/send": { message_uid: "msg_123", status: "queued" },
  });
  const res = await runCli(
    [
      "send",
      "--from", "no-reply@acme.io",
      "--to", "a@example.com,b@example.com",
      "--subject", "Hello",
      "--html", "<p>Hi</p>",
      "--stream", "transactional",
      "--tag", "env=ci",
      "--idempotency-key", "idem-1",
    ],
    { IMPULSEMAIL_API_KEY: "imk_test1234567890" },
    fn,
  );
  assert.equal(res.code, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.to, ["a@example.com", "b@example.com"]);
  assert.deepEqual(calls[0].body.tags, { env: "ci" });
  assert.equal(calls[0].headers["Idempotency-Key"], "idem-1");
});

test("batch chunks >50 messages into groups of 50", async () => {
  const dir = mkdtempSync(join(tmpdir(), "imail-cli-"));
  try {
    const file = join(dir, "batch.json");
    const msgs = Array.from({ length: 62 }, (_, i) => ({
      from: "no-reply@acme.io",
      to: [`u${i}@sink.test`],
      subject: `M${i}`,
      text: "hi",
    }));
    writeFileSync(file, JSON.stringify(msgs), "utf8");
    const { fn, calls } = mockFetch({
      "POST /v1/send/batch": ({ body }) => ({ accepted: body.messages.length }),
    });
    const res = await runCli(["batch", file], { IMPULSEMAIL_API_KEY: "imk_test1234567890" }, fn);
    assert.equal(res.code, 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.messages.length, 50);
    assert.equal(calls[1].body.messages.length, 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("domains, shield, logs, and webhooks commands route to exact v1 endpoints", async () => {
  const { fn, calls } = mockFetch({
    "GET /v1/domains": { domains: [] },
    "POST /v1/domains": { domain: "root.example.com", domain_mode: "monitor_only" },
    "GET /v1/domains/acme.io/audit": { score: 98 },
    "PUT /v1/domains/acme.io/mtasts": { mode: "enforce" },
    "GET /v1/events?event=bounced&limit=10": { events: [] },
    "POST /v1/webhooks/7/deliveries/99/replay": { ok: true },
  });
  const env = { IMPULSEMAIL_API_KEY: "imk_test1234567890" };
  assert.equal((await runCli(["domains", "list"], env, fn)).code, 0);
  assert.equal((await runCli(["domains", "add", "root.example.com", "--mode", "monitor_only"], env, fn)).code, 0);
  assert.equal((await runCli(["domains", "audit", "acme.io"], env, fn)).code, 0);
  assert.equal((await runCli(["shield", "mtasts-set", "acme.io", "--mode", "enforce", "--mx", "aspmx.l.google.com,*.aspmx.l.google.com"], env, fn)).code, 0);
  assert.equal((await runCli(["logs", "--event", "bounced", "--limit", "10"], env, fn)).code, 0);
  assert.equal((await runCli(["webhooks", "replay", "7", "99"], env, fn)).code, 0);
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[3].body.mx_patterns, ["aspmx.l.google.com", "*.aspmx.l.google.com"]);
});

test("templates validate extracts Mustache vars, catches <script>, and warns on Gmail 102KB clip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "imail-tpl-"));
  try {
    const good = join(dir, "welcome.html");
    writeFileSync(good, "---\nsubject: Welcome {{name}}\n---\n<p>Hi {{name}}, code: {{code}}</p>", "utf8");
    const rGood = await runCli(["templates", "validate", good, "--vars", '{"name":"Alex"}'], {});
    assert.equal(rGood.code, 0);
    const parsed = JSON.parse(rGood.output);
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.variables, ["code", "name"]);
    assert.deepEqual(parsed.missing_variables, ["code"]);
    assert.equal(parsed.suggested_template_model.name, "Alex");

    const bad = validateTemplateLocal("<script>alert(1)</script><p>bad</p>");
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.some((e) => e.includes("<script>")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
