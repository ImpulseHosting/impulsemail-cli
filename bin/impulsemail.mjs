#!/usr/bin/env node
/**
 * @impulsemail/cli — Official Zero-Dependency ImpulseMail CLI (v1.1.0).
 *
 * Commands:
 *   impulsemail doctor [--domain <domain>]
 *   impulsemail send --from <addr> --to <addr[,addr]> --subject <text> [--html <html> | --html-file <path>] [--text <text>] [--template <slug>] [--vars '<json>'] [--stream transactional|broadcast] [--send-at <iso>] [--tag <k=v>] [--idempotency-key <key>]
 *   impulsemail batch <file.json>
 *   impulsemail domains [list | add <domain> [--mode sending|monitor_only] | verify <domain> | audit <domain> | delete <domain>]
 *   impulsemail shield [summary [--domain <d>] | mtasts <domain> | mtasts-set <domain> --mode <testing|enforce|none> --mx <pat,pat> [--max-age 604800] | tlsrpt [--domain <d>] | advisor [--domain <d>]]
 *   impulsemail logs [--event <type>] [--domain <d>] [--limit 25]
 *   impulsemail webhooks [list | create --url <https://...> --events <a,b> | test <id> | deliveries <id> | replay <id> <delivery_id> | delete <id>]
 *   impulsemail templates push [dir] [--layout <slug>] [--dry-run]
 *   impulsemail templates pull [dir]
 *   impulsemail templates validate <file> [--vars '<json>'] [--layout <slug>]
 *   impulsemail templates preview <file> [--vars '<json>'] [--port 4173]
 *   impulsemail layouts push [dir] [--dry-run]
 *   impulsemail layouts pull [dir]
 *   impulsemail validate <email...>
 *   impulsemail test placement <file> [--subject <text>] [--from <addr>] [--min-score 80] [--max-spam 3.0] [--mode content_only|seed_live]
 *
 * Environment:
 *   IMPULSEMAIL_API_KEY   API key (`imk_...`)
 *   IMPULSEMAIL_BASE_URL  HTTPS API base URL (default: https://api.impulsemail.io)
 */

import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CLI_VERSION = "1.1.0";

export function normalizeBaseUrl(raw) {
  const s = String(raw || "https://api.impulsemail.io").trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  const u = new URL(s);
  if (u.protocol !== "https:" && u.hostname !== "localhost" && u.hostname !== "127.0.0.1") {
    throw new Error("IMPULSEMAIL_BASE_URL must use https://");
  }
  return u.origin;
}

export function slugFromFilename(file) {
  const base = basename(file, extname(file)).toLowerCase();
  return base.replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 64);
}

function safeSegment(val, label = "value") {
  const clean = String(val || "").trim();
  if (!clean || clean.length > 254 || clean.includes("..") || clean.includes("/") || clean.includes("\\")) {
    throw new Error(`Invalid ${label}: ${val}`);
  }
  return encodeURIComponent(clean);
}

/**
 * Parse optional YAML-like frontmatter (`---\nname: ...\nsubject: ...\nlayout: ...\n---`)
 * from HTML or MJML template files.
 */
export function parseFrontmatter(raw) {
  const m = String(raw || "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: String(raw || "") };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      const k = line.slice(0, idx).trim().toLowerCase();
      const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      if (k) meta[k] = v;
    }
  }
  return { meta, body: m[2] };
}

/**
 * Extract Mustache variables (`{{var}}`, `{{{raw}}}`) and render a local preview.
 */
export function extractMustacheVars(source) {
  const found = new Set();
  const re = /\{\{\{?\s*([a-zA-Z0-9_.-]+)\s*\}?\}\}/g;
  let match;
  while ((match = re.exec(String(source || ""))) !== null) {
    const name = match[1];
    if (name && !name.startsWith("@")) found.add(name);
  }
  return Array.from(found).sort();
}

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function lookupVar(vars, path) {
  const parts = String(path).split(".");
  let cur = vars;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object" || !(p in cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

export function renderMustacheLocal(source, vars = {}) {
  const rawRe = /\{\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}\}/g;
  const escRe = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let out = String(source || "").replace(rawRe, (m, key) => {
    const v = lookupVar(vars, key);
    return v === undefined ? m : String(v);
  });
  out = out.replace(escRe, (m, key) => {
    const v = lookupVar(vars, key);
    return v === undefined ? m : escHtml(v);
  });
  return out;
}

export function validateTemplateLocal(rawSource, vars = {}, subject = "") {
  const { meta, body } = parseFrontmatter(rawSource);
  const resolvedSubject = subject || meta.subject || "";
  const variables = Array.from(
    new Set([...extractMustacheVars(resolvedSubject), ...extractMustacheVars(body)]),
  ).sort();
  const suggestedTemplateModel = {};
  for (const v of variables) {
    suggestedTemplateModel[v] = lookupVar(vars, v) ?? `${v}_value`;
  }
  const missingVariables = variables.filter((v) => lookupVar(vars, v) === undefined);
  const providedKeys = Object.keys(vars || {});
  const unusedVariables = providedKeys.filter((k) => !variables.includes(k));
  const renderedSubject = renderMustacheLocal(resolvedSubject, suggestedTemplateModel);
  const renderedHtml = renderMustacheLocal(body, suggestedTemplateModel);
  const byteSize = Buffer.byteLength(renderedHtml, "utf8");
  const warnings = [];
  const errors = [];

  if (!renderedHtml.trim()) errors.push("Template body is empty.");
  if (/<script[\s>]/i.test(renderedHtml)) errors.push("Unsafe <script> tag detected in email HTML.");
  if (byteSize > 102 * 1024) {
    warnings.push(`Rendered HTML is ${(byteSize / 1024).toFixed(1)} KB (exceeds Gmail's 102 KB clipping threshold).`);
  }
  if (/http:\/\/(?!localhost|127\.0\.0\.1)/i.test(renderedHtml)) {
    warnings.push("Plain http:// link or image detected; use https:// to avoid mixed-content spam penalties.");
  }
  if (/bit\.ly|tinyurl\.com|t\.co\//i.test(renderedHtml)) {
    warnings.push("Public URL shortener detected; mailbox providers frequently penalize shortened links.");
  }
  if (!resolvedSubject.trim()) {
    warnings.push("No subject found in frontmatter or --subject flag.");
  }

  return {
    valid: errors.length === 0,
    subject: renderedSubject,
    byte_size: byteSize,
    gmail_clipped: byteSize > 102 * 1024,
    variables,
    missing_variables: missingVariables,
    unused_variables: unusedVariables,
    suggested_template_model: suggestedTemplateModel,
    errors,
    warnings,
    rendered_html: renderedHtml,
  };
}

/**
 * Discover `.html`, `.mjml`, and `.tsx`/`.jsx` templates in a directory.
 */
export function scanTemplateDirectory(dir) {
  const abs = resolve(dir);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new Error(`Directory not found: ${abs}`);
  }
  const entries = readdirSync(abs).sort();
  const seen = new Map();
  for (const f of entries) {
    const ext = extname(f).toLowerCase();
    if (![".html", ".mjml", ".tsx", ".jsx"].includes(ext)) continue;
    const slug = slugFromFilename(f);
    if (!slug) continue;
    const fullPath = join(abs, f);
    const raw = readFileSync(fullPath, "utf8");
    const { meta, body } = parseFrontmatter(raw);
    const jsonPath = join(abs, `${basename(f, ext)}.json`);
    const txtPath = join(abs, `${basename(f, ext)}.txt`);
    let sidecar = {};
    if (existsSync(jsonPath)) {
      try {
        sidecar = JSON.parse(readFileSync(jsonPath, "utf8"));
      } catch {
        throw new Error(`Invalid JSON sidecar: ${jsonPath}`);
      }
    }
    const text = existsSync(txtPath) ? readFileSync(txtPath, "utf8") : (sidecar.text || "");
    seen.set(slug, {
      slug,
      file: f,
      path: fullPath,
      kind: ext === ".mjml" ? "mjml" : (ext === ".tsx" || ext === ".jsx" ? "react_email" : "html"),
      name: sidecar.name || meta.name || slug,
      subject: sidecar.subject || meta.subject || `Notification: ${slug}`,
      layout_slug: sidecar.layout_slug || sidecar.layout || meta.layout_slug || meta.layout || "",
      body,
      text,
    });
  }
  return Array.from(seen.values());
}

export async function apiRequest(client, method, path, body, extraHeaders = {}) {
  const url = `${client.baseUrl}${path}`;
  const headers = {
    Accept: "application/json",
    "User-Agent": `impulsemail-cli/${CLI_VERSION}`,
    ...(client.apiKey ? { Authorization: `Bearer ${client.apiKey}` } : {}),
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...extraHeaders,
  };
  const res = await client.fetchFn(url, {
    method,
    redirect: "error",
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const detail = json?.detail || json?.error || `HTTP ${res.status}`;
    throw new Error(`${method} ${path} failed (${res.status}): ${detail}`);
  }
  return json;
}

export async function pushTemplates(dir, opts, client) {
  const items = scanTemplateDirectory(dir);
  const results = [];
  for (const item of items) {
    let html = item.body;
    let text = item.text;
    const layoutSlug = opts.layout || item.layout_slug || "";

    if (item.kind === "react_email") {
      try {
        const { render } = await import("@react-email/render");
        const mod = await import(pathToFileURL(item.path).href);
        const Comp = mod.default || Object.values(mod)[0];
        if (typeof Comp !== "function") {
          throw new Error(`No default React component exported by ${item.file}`);
        }
        html = await render(Comp({}));
      } catch (e) {
        throw new Error(
          `React Email file ${item.file} requires @react-email/render (or pre-render to .html): ${e.message}`,
        );
      }
    }

    if (!opts.dryRun) {
      if (item.kind === "mjml" || layoutSlug) {
        const compiled = await apiRequest(client, "POST", "/v1/templates/compile", {
          ...(item.kind === "mjml" ? { mjml: html } : { html }),
          ...(text ? { text } : {}),
          ...(layoutSlug ? { layout_slug: layoutSlug } : {}),
        });
        html = compiled.html || html;
        text = compiled.text || text;
      }
      await apiRequest(client, "POST", "/v1/templates", {
        slug: item.slug,
        name: item.name,
        subject: item.subject,
        html,
        text,
      });
    }
    results.push({ slug: item.slug, kind: item.kind, layout_slug: layoutSlug || null, dry_run: Boolean(opts.dryRun) });
  }
  return results;
}

export async function pullTemplates(dir, client) {
  const abs = resolve(dir);
  mkdirSync(abs, { recursive: true });
  const data = await apiRequest(client, "GET", "/v1/templates");
  const list = Array.isArray(data.templates) ? data.templates : [];
  for (const tpl of list) {
    const slug = String(tpl.slug || "").trim();
    if (!slug) continue;
    const header = `---\nname: ${tpl.name || slug}\nsubject: ${tpl.subject || ""}\n---\n`;
    writeFileSync(join(abs, `${slug}.html`), header + String(tpl.html || ""), "utf8");
    if (tpl.text) {
      writeFileSync(join(abs, `${slug}.txt`), String(tpl.text), "utf8");
    }
  }
  return list.length;
}

export async function pushLayouts(dir, opts, client) {
  const items = scanTemplateDirectory(dir);
  const results = [];
  for (const item of items) {
    if (!/\{\{\{?\s*@content\s*\}?\}\}/.test(item.body)) {
      throw new Error(`Layout ${item.file} is missing required {{{@content}}} slot.`);
    }
    if (!opts.dryRun) {
      await apiRequest(client, "POST", "/v1/layouts", {
        slug: item.slug,
        name: item.name,
        html: item.body,
        text: item.text,
      });
    }
    results.push({ slug: item.slug, dry_run: Boolean(opts.dryRun) });
  }
  return results;
}

export async function runDoctor(client, domainFilter = "") {
  const checks = [];
  let healthy = true;

  // 1. Key format check
  if (!client.apiKey) {
    checks.push({ check: "api_key", ok: false, detail: "IMPULSEMAIL_API_KEY is not set." });
    healthy = false;
  } else {
    const looksValid = /^imk_[A-Za-z0-9_-]{8,}$/.test(client.apiKey);
    checks.push({
      check: "api_key",
      ok: true,
      detail: looksValid ? `Present (${client.apiKey.slice(0, 10)}...)` : "Present (custom token format)",
    });
  }

  // 2. /healthz reachability
  const t0 = Date.now();
  try {
    const h = await apiRequest({ ...client, apiKey: "" }, "GET", "/healthz");
    checks.push({
      check: "api_healthz",
      ok: true,
      latency_ms: Date.now() - t0,
      detail: `${client.baseUrl}/healthz -> ${h?.status || "ok"}`,
    });
  } catch (e) {
    checks.push({ check: "api_healthz", ok: false, detail: e instanceof Error ? e.message : String(e) });
    healthy = false;
  }

  if (!client.apiKey) {
    return { healthy: false, cli_version: CLI_VERSION, base_url: client.baseUrl, checks };
  }

  // 3. Authenticated domains check
  try {
    const dRes = await apiRequest(client, "GET", "/v1/domains");
    const domains = Array.isArray(dRes.domains) ? dRes.domains : [];
    const verified = domains.filter((d) => String(d.status || "").toLowerCase() === "verified");
    const monitorOnly = domains.filter((d) => String(d.domain_mode || d.mode || "") === "monitor_only");
    checks.push({
      check: "domains",
      ok: domains.length > 0,
      total: domains.length,
      verified: verified.length,
      monitor_only: monitorOnly.length,
      detail: `${domains.length} domain(s) (${verified.length} verified sending, ${monitorOnly.length} monitor-only)`,
    });
    if (domains.length === 0) healthy = false;
  } catch (e) {
    checks.push({ check: "domains", ok: false, detail: e instanceof Error ? e.message : String(e) });
    healthy = false;
  }

  // 4. Domain Shield summary
  try {
    const qs = domainFilter ? `?domain=${encodeURIComponent(domainFilter)}` : "";
    const sRes = await apiRequest(client, "GET", `/v1/shield/summary${qs}`);
    checks.push({
      check: "domain_shield",
      ok: true,
      dmarc_pass_rate: sRes.dmarc_pass_rate ?? sRes.pass_rate ?? null,
      detail: "Domain Shield summary reachable",
    });
  } catch (e) {
    checks.push({ check: "domain_shield", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  // 5. Deliverability Advisor
  try {
    const qs = domainFilter ? `?domain=${encodeURIComponent(domainFilter)}` : "";
    const aRes = await apiRequest(client, "GET", `/v1/deliverability/advisor${qs}`);
    checks.push({
      check: "deliverability_advisor",
      ok: true,
      score: aRes.score ?? null,
      grade: aRes.grade ?? null,
      detail: aRes.score != null ? `Health Score ${aRes.score}/100 (${aRes.grade || "n/a"})` : "Advisor reachable",
    });
  } catch (e) {
    checks.push({ check: "deliverability_advisor", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  return { healthy, cli_version: CLI_VERSION, base_url: client.baseUrl, checks };
}

function parseJsonFlag(raw, name) {
  if (!raw) return {};
  try {
    return JSON.parse(String(raw));
  } catch (e) {
    throw new Error(`Invalid JSON for --${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function startTemplatePreviewServer(filePath, vars = {}, port = 4173) {
  const abs = resolve(filePath);
  const server = createServer((req, res) => {
    const raw = readFileSync(abs, "utf8");
    const report = validateTemplateLocal(raw, vars);
    if (req.url === "/raw") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(report.rendered_html);
      return;
    }
    const shell = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>ImpulseMail Preview — ${escHtml(basename(abs))}</title>
<style>
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f8fafc;color:#0f172a}
  body.dark{background:#0b1120;color:#e2e8f0}
  header{display:flex;align-items:center;justify-content:space-between;padding:12px 20px;border-bottom:1px solid #cbd5e1;background:#fff}
  body.dark header{background:#0f172a;border-color:#1e293b}
  .pill{font-size:12px;padding:3px 9px;border-radius:999px;background:#e0f2fe;color:#0369a1;font-weight:600}
  .warn{background:#fef3c7;color:#92400e}
  main{max-width:760px;margin:24px auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 4px 24px rgba(15,23,42,.08)}
  body.dark main{background:#111827}
  iframe{width:100%;height:78vh;border:0;background:#fff}
  button{padding:6px 12px;border-radius:6px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;font-weight:600}
</style></head>
<body>
<header>
  <div><strong>${escHtml(basename(abs))}</strong> &middot; Subject: <span>${escHtml(report.subject || "(none)")}</span></div>
  <div style="display:flex;gap:8px;align-items:center;">
    <span class="pill ${report.gmail_clipped ? "warn" : ""}">${(report.byte_size / 1024).toFixed(1)} KB ${report.gmail_clipped ? "(Gmail Clip Risk)" : "(OK)"}</span>
    <button onclick="document.body.classList.toggle('dark')">Toggle Dark Chrome</button>
    <button onclick="location.reload()">Refresh</button>
  </div>
</header>
<main><iframe src="/raw"></iframe></main>
</body></html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(shell);
  });
  return new Promise((resolvePromise, rejectPromise) => {
    server.on("error", rejectPromise);
    server.listen(port, "127.0.0.1", () => resolvePromise(server));
  });
}

function usageText() {
  return [
    `ImpulseMail CLI v${CLI_VERSION}`,
    "",
    "Usage:",
    "  impulsemail doctor [--domain <domain>]",
    "  impulsemail send --from <addr> --to <addr[,addr]> --subject <text> [--html <html> | --html-file <path>] [--text <text>] [--template <slug>] [--vars '<json>'] [--stream transactional|broadcast] [--send-at <iso>] [--tag <k=v>] [--idempotency-key <key>]",
    "  impulsemail batch <messages.json>",
    "  impulsemail domains [list | add <domain> [--mode sending|monitor_only] | verify <domain> | audit <domain> | delete <domain>]",
    "  impulsemail shield [summary [--domain <d>] | mtasts <domain> | mtasts-set <domain> --mode <testing|enforce|none> --mx <pat,pat> [--max-age 604800] | tlsrpt [--domain <d>] | advisor [--domain <d>]]",
    "  impulsemail logs [--event <type>] [--domain <d>] [--limit 25]",
    "  impulsemail webhooks [list | create --url <https://...> --events <a,b> | test <id> | deliveries <id> | replay <id> <delivery_id> | delete <id>]",
    "  impulsemail templates push [dir] [--layout <slug>] [--dry-run]",
    "  impulsemail templates pull [dir]",
    "  impulsemail templates validate <file> [--vars '<json>'] [--subject <text>]",
    "  impulsemail templates preview <file> [--vars '<json>'] [--port 4173]",
    "  impulsemail layouts push [dir] [--dry-run]",
    "  impulsemail layouts pull [dir]",
    "  impulsemail validate <email...>",
    "  impulsemail test placement <file> [--subject <text>] [--from <addr>] [--min-score 80] [--max-spam 3.0]",
  ].join("\n");
}

export async function runCli(argv, env = process.env, fetchFn = globalThis.fetch) {
  const args = [];
  const flags = {};
  const tags = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-v" || a === "--version") {
      return { code: 0, output: `impulsemail-cli/${CLI_VERSION}` };
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        if (k === "tag") tags.push(v);
        else flags[k] = v;
      } else {
        const k = a.slice(2);
        if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
          const v = argv[++i];
          if (k === "tag") tags.push(v);
          else flags[k] = v;
        } else {
          flags[k] = true;
        }
      }
    } else {
      args.push(a);
    }
  }

  const [cmd, sub, target, arg4] = args;
  if (!cmd || cmd === "help" || flags.help) {
    return { code: 0, output: usageText() };
  }

  const apiKey = String(flags["api-key"] || env.IMPULSEMAIL_API_KEY || "").trim();
  const baseUrl = normalizeBaseUrl(flags["base-url"] || env.IMPULSEMAIL_BASE_URL);
  const client = { apiKey, baseUrl, fetchFn };

  // Commands that can run without API key
  if (cmd === "templates" && sub === "validate") {
    if (!target) return { code: 1, output: "Error: Provide a template file path." };
    const raw = readFileSync(resolve(target), "utf8");
    const vars = parseJsonFlag(flags.vars, "vars");
    const report = validateTemplateLocal(raw, vars, flags.subject ? String(flags.subject) : "");
    const { rendered_html: _omit, ...summary } = report;
    return { code: report.valid ? 0 : 2, output: JSON.stringify(summary, null, 2) };
  }

  if (cmd === "templates" && sub === "preview") {
    if (!target) return { code: 1, output: "Error: Provide a template file path." };
    const vars = parseJsonFlag(flags.vars, "vars");
    const port = Number(flags.port || 4173);
    await startTemplatePreviewServer(target, vars, port);
    return {
      code: 0,
      keepAlive: true,
      output: `Live template preview running at http://127.0.0.1:${port} (Ctrl+C to stop)`,
    };
  }

  if (cmd === "doctor") {
    const report = await runDoctor(client, flags.domain ? String(flags.domain) : "");
    return { code: report.healthy ? 0 : 2, output: JSON.stringify(report, null, 2) };
  }

  if (!apiKey && !flags["dry-run"]) {
    return { code: 1, output: "Error: Set IMPULSEMAIL_API_KEY (or pass --api-key)." };
  }

  // Send single email
  if (cmd === "send") {
    const from = String(flags.from || "").trim();
    const toRaw = String(flags.to || "").trim();
    const subject = String(flags.subject || "").trim();
    const templateSlug = String(flags.template || "").trim();
    if (!from || !toRaw) {
      return { code: 1, output: "Error: --from and --to are required." };
    }
    const to = toRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const payload = { from, to };
    if (subject) payload.subject = subject;
    if (flags["html-file"]) {
      payload.html = parseFrontmatter(readFileSync(resolve(String(flags["html-file"])), "utf8")).body;
    } else if (flags.html) {
      payload.html = String(flags.html);
    }
    if (flags.text) payload.text = String(flags.text);
    if (templateSlug) {
      payload.template_slug = templateSlug;
      if (flags.vars) payload.template_vars = parseJsonFlag(flags.vars, "vars");
    }
    if (flags.stream) payload.stream = String(flags.stream);
    if (flags["send-at"]) payload.send_at = String(flags["send-at"]);
    if (tags.length > 0) {
      payload.tags = {};
      for (const pair of tags) {
        const eq = pair.indexOf("=");
        if (eq > 0) payload.tags[pair.slice(0, eq)] = pair.slice(eq + 1);
        else payload.tags[pair] = "true";
      }
    }
    const headers = flags["idempotency-key"] ? { "Idempotency-Key": String(flags["idempotency-key"]) } : {};
    const out = await apiRequest(client, "POST", "/v1/send", payload, headers);
    return { code: 0, output: JSON.stringify(out, null, 2) };
  }

  // Batch send (auto-chunked in groups of 50)
  if (cmd === "batch") {
    const file = sub;
    if (!file) return { code: 1, output: "Error: Provide a JSON file containing an array of messages." };
    const parsed = JSON.parse(readFileSync(resolve(file), "utf8"));
    const messages = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.messages) ? parsed.messages : null);
    if (!messages || messages.length === 0) {
      return { code: 1, output: "Error: Batch JSON must be a non-empty array (or { messages: [...] })." };
    }
    const batches = [];
    for (let i = 0; i < messages.length; i += 50) {
      const chunk = messages.slice(i, i + 50);
      const res = await apiRequest(client, "POST", "/v1/send/batch", { messages: chunk });
      batches.push(res);
    }
    return {
      code: 0,
      output: JSON.stringify({ total_messages: messages.length, chunks: batches.length, results: batches }, null, 2),
    };
  }

  // Domains
  if (cmd === "domains") {
    const action = sub || "list";
    if (action === "list") {
      return { code: 0, output: JSON.stringify(await apiRequest(client, "GET", "/v1/domains"), null, 2) };
    }
    if (action === "add") {
      if (!target) return { code: 1, output: "Error: Provide a domain name." };
      const body = { domain: target, ...(flags.mode ? { domain_mode: String(flags.mode) } : {}) };
      return { code: 0, output: JSON.stringify(await apiRequest(client, "POST", "/v1/domains", body), null, 2) };
    }
    if (action === "verify") {
      if (!target) return { code: 1, output: "Error: Provide a domain name." };
      return {
        code: 0,
        output: JSON.stringify(await apiRequest(client, "POST", `/v1/domains/${safeSegment(target, "domain")}/verify`), null, 2),
      };
    }
    if (action === "audit") {
      if (!target) return { code: 1, output: "Error: Provide a domain name." };
      return {
        code: 0,
        output: JSON.stringify(await apiRequest(client, "GET", `/v1/domains/${safeSegment(target, "domain")}/audit`), null, 2),
      };
    }
    if (action === "delete") {
      if (!target) return { code: 1, output: "Error: Provide a domain name." };
      return {
        code: 0,
        output: JSON.stringify(await apiRequest(client, "DELETE", `/v1/domains/${safeSegment(target, "domain")}`), null, 2),
      };
    }
    return { code: 1, output: `Unknown domains subcommand: ${action}` };
  }

  // Domain Shield & Deliverability Advisor
  if (cmd === "shield") {
    const action = sub || "summary";
    if (action === "summary") {
      const qs = flags.domain ? `?domain=${encodeURIComponent(String(flags.domain))}` : "";
      return { code: 0, output: JSON.stringify(await apiRequest(client, "GET", `/v1/shield/summary${qs}`), null, 2) };
    }
    if (action === "mtasts") {
      if (!target) return { code: 1, output: "Error: Provide a domain name." };
      return {
        code: 0,
        output: JSON.stringify(await apiRequest(client, "GET", `/v1/domains/${safeSegment(target, "domain")}/mtasts`), null, 2),
      };
    }
    if (action === "mtasts-set") {
      if (!target) return { code: 1, output: "Error: Provide a domain name." };
      const mode = String(flags.mode || "testing");
      const mxPatterns = String(flags.mx || "").split(",").map((s) => s.trim()).filter(Boolean);
      const maxAge = Number(flags["max-age"] || 604800);
      return {
        code: 0,
        output: JSON.stringify(
          await apiRequest(client, "PUT", `/v1/domains/${safeSegment(target, "domain")}/mtasts`, {
            mode,
            mx_patterns: mxPatterns,
            max_age: maxAge,
          }),
          null,
          2,
        ),
      };
    }
    if (action === "tlsrpt") {
      const params = new URLSearchParams();
      if (flags.domain) params.set("domain", String(flags.domain));
      if (flags.limit) params.set("limit", String(flags.limit));
      const qs = params.toString() ? `?${params.toString()}` : "";
      return { code: 0, output: JSON.stringify(await apiRequest(client, "GET", `/v1/tlsrpt/reports${qs}`), null, 2) };
    }
    if (action === "advisor") {
      const qs = flags.domain ? `?domain=${encodeURIComponent(String(flags.domain))}` : "";
      return { code: 0, output: JSON.stringify(await apiRequest(client, "GET", `/v1/deliverability/advisor${qs}`), null, 2) };
    }
    return { code: 1, output: `Unknown shield subcommand: ${action}` };
  }

  // Logs / Events
  if (cmd === "logs") {
    const params = new URLSearchParams();
    if (flags.event) params.set("event", String(flags.event));
    if (flags.domain) params.set("domain", String(flags.domain));
    params.set("limit", String(flags.limit || 25));
    return { code: 0, output: JSON.stringify(await apiRequest(client, "GET", `/v1/events?${params.toString()}`), null, 2) };
  }

  // Webhooks
  if (cmd === "webhooks") {
    const action = sub || "list";
    if (action === "list") {
      return { code: 0, output: JSON.stringify(await apiRequest(client, "GET", "/v1/webhooks"), null, 2) };
    }
    if (action === "create") {
      const url = String(flags.url || "").trim();
      const events = String(flags.events || "delivered,bounced,complained").split(",").map((s) => s.trim()).filter(Boolean);
      if (!url) return { code: 1, output: "Error: --url is required." };
      return { code: 0, output: JSON.stringify(await apiRequest(client, "POST", "/v1/webhooks", { url, events }), null, 2) };
    }
    if (action === "test") {
      if (!target) return { code: 1, output: "Error: Provide webhook id." };
      return { code: 0, output: JSON.stringify(await apiRequest(client, "POST", `/v1/webhooks/${safeSegment(target, "id")}/test`), null, 2) };
    }
    if (action === "deliveries") {
      if (!target) return { code: 1, output: "Error: Provide webhook id." };
      return { code: 0, output: JSON.stringify(await apiRequest(client, "GET", `/v1/webhooks/${safeSegment(target, "id")}/deliveries`), null, 2) };
    }
    if (action === "replay") {
      if (!target || !arg4) return { code: 1, output: "Error: Usage: impulsemail webhooks replay <webhook_id> <delivery_id>" };
      return {
        code: 0,
        output: JSON.stringify(
          await apiRequest(client, "POST", `/v1/webhooks/${safeSegment(target, "webhook_id")}/deliveries/${safeSegment(arg4, "delivery_id")}/replay`),
          null,
          2,
        ),
      };
    }
    if (action === "delete") {
      if (!target) return { code: 1, output: "Error: Provide webhook id." };
      return { code: 0, output: JSON.stringify(await apiRequest(client, "DELETE", `/v1/webhooks/${safeSegment(target, "id")}`), null, 2) };
    }
    return { code: 1, output: `Unknown webhooks subcommand: ${action}` };
  }

  // Templates push / pull
  if (cmd === "templates" && sub === "push") {
    const res = await pushTemplates(target || "./emails", { layout: flags.layout || "", dryRun: Boolean(flags["dry-run"]) }, client);
    return { code: 0, output: JSON.stringify({ pushed: res.length, templates: res }, null, 2) };
  }
  if (cmd === "templates" && sub === "pull") {
    const count = await pullTemplates(target || "./emails", client);
    return { code: 0, output: JSON.stringify({ pulled: count, dir: resolve(target || "./emails") }, null, 2) };
  }
  if (cmd === "layouts" && sub === "push") {
    const res = await pushLayouts(target || "./layouts", { dryRun: Boolean(flags["dry-run"]) }, client);
    return { code: 0, output: JSON.stringify({ pushed: res.length, layouts: res }, null, 2) };
  }
  if (cmd === "layouts" && sub === "pull") {
    const abs = resolve(target || "./layouts");
    mkdirSync(abs, { recursive: true });
    const data = await apiRequest(client, "GET", "/v1/layouts");
    const list = Array.isArray(data.layouts) ? data.layouts : [];
    for (const ly of list) {
      writeFileSync(join(abs, `${ly.slug}.html`), String(ly.html || ""), "utf8");
    }
    return { code: 0, output: JSON.stringify({ pulled: list.length, dir: abs }, null, 2) };
  }
  if (cmd === "validate") {
    const emails = args.slice(1);
    if (emails.length === 0) return { code: 1, output: "Error: Provide one or more email addresses." };
    const out = emails.length === 1
      ? await apiRequest(client, "POST", "/v1/validate", { email: emails[0] })
      : await apiRequest(client, "POST", "/v1/validate/batch", { emails });
    return { code: 0, output: JSON.stringify(out, null, 2) };
  }
  if (cmd === "test" && sub === "placement") {
    if (!target) return { code: 1, output: "Error: Provide a template file path." };
    const raw = readFileSync(resolve(target), "utf8");
    const { meta, body } = parseFrontmatter(raw);
    const res = await apiRequest(client, "POST", "/v1/tests/placement", {
      from: String(flags.from || meta.from || ""),
      subject: String(flags.subject || meta.subject || basename(target)),
      html: body,
      mode: String(flags.mode || "content_only"),
    });
    const minScore = flags["min-score"] ? Number(flags["min-score"]) : 0;
    const maxSpam = flags["max-spam"] ? Number(flags["max-spam"]) : 10;
    const failed = (minScore > 0 && Number(res.content_score || 0) < minScore) || Number(res.spam_score || 0) > maxSpam;
    return { code: failed ? 2 : 0, output: JSON.stringify(res, null, 2) };
  }

  return { code: 1, output: `Unknown command: ${args.join(" ")}` };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  runCli(process.argv.slice(2))
    .then((r) => {
      console.log(r.output);
      if (!r.keepAlive) process.exit(r.code);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
