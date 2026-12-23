# `@impulsemail/cli`

Official zero-dependency CLI for [ImpulseMail](https://impulsemail.io) — environment diagnostics (`doctor`), single & batch sending, Domain Shield & Hosted MTA-STS, live delivery logs, webhooks & replay, local template validation/preview, React Email / MJML / Mustache Git sync, pre-send recipient validation, and CI/CD inbox placement gates.

## Install

```bash
# Run directly with npx
npx @impulsemail/cli --help

# Or install globally via npm
npm install -g @impulsemail/cli

# Or install via Homebrew (macOS / Linux)
brew install ImpulseHosting/tap/impulsemail
```

## Quick Start

```bash
export IMPULSEMAIL_API_KEY="imk_..."

# 1. Verify API key, /healthz, domains, Domain Shield & Deliverability Advisor
impulsemail doctor

# 2. Send a transactional email (or test against @sink.test in CI)
impulsemail send \
  --from no-reply@yourdomain.com \
  --to delivered@sink.test \
  --subject "Deploy smoke test" \
  --html "<p>Hello from CI</p>"

# 3. Batch send from JSON (automatically chunked in groups of 50)
impulsemail batch ./messages.json

# 4. Inspect domains, Domain Shield, Hosted MTA-STS & live logs
impulsemail domains list
impulsemail domains audit yourdomain.com
impulsemail shield summary --domain yourdomain.com
impulsemail shield mtasts-set yourdomain.com --mode enforce --mx "aspmx.l.google.com,*.aspmx.l.google.com"
impulsemail logs --event bounced --limit 20

# 5. Manage webhooks & replay failed deliveries
impulsemail webhooks list
impulsemail webhooks create --url https://app.yourdomain.com/webhooks/mail --events delivered,bounced,complained
impulsemail webhooks replay 12 8401

# 6. Validate & live-preview templates locally (zero build step)
impulsemail templates validate ./emails/welcome.html --vars '{"name":"Alex"}'
impulsemail templates preview ./emails/welcome.html --vars '{"name":"Alex"}' --port 4173

# 7. Sync templates & Master Layouts with Git
impulsemail templates push ./emails --layout brand-card
impulsemail templates pull ./emails
impulsemail layouts push ./layouts

# 8. Pre-send email validation & CI placement gate
impulsemail validate alice@company.com bob@gmial.com
impulsemail test placement ./emails/welcome.html --min-score 85 --max-spam 2.5
```

## Documentation

- Developer Docs: https://docs.impulsemail.io/developers/sdks
- OpenAPI 3.1 Spec: https://api.impulsemail.io/openapi.json
- License: MIT
