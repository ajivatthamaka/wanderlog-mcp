# Wanderlog MCP on Cloudflare Workers

A remote MCP server for claude.ai custom connectors, built from the same tools as the
stdio server in `../src`. It runs on Cloudflare Workers:

- **`/mcp`** — Streamable HTTP MCP endpoint, guarded by OAuth (`@cloudflare/workers-oauth-provider`).
- **`/authorize`** — a one-page sign-in: the owner types `AUTH_PASSWORD` once when adding the
  connector. Ten wrong passwords in an hour lock the page for that hour.
- **`/register`** — dynamic client registration, limited to claude.ai's callback URLs.
- Each MCP session is a Durable Object (`WanderlogMCP`, from the `agents` package). It keeps the
  ShareDB WebSockets to Wanderlog open between calls and closes them after 5 idle minutes.

The Wanderlog cookie lives only in the Worker secret `WANDERLOG_COOKIE`; clients never send it.

Differences from the Node server:

- `ws` is replaced by `src/ws-shim.ts` (Workers outbound WebSocket via `fetch` + `Upgrade`).
- `wanderlog_delete_trip` is turned off: it depends on a backup file a Worker cannot keep.
  `wanderlog_backup_trip` and `wanderlog_export_expenses_csv` write to the Worker's temporary
  `/tmp`, so their files do not survive the request.

## Deploy

```bash
cd cloudflare
npm install
npx wrangler login                        # or CLOUDFLARE_API_TOKEN
# OAUTH_KV already exists (id in wrangler.jsonc); a new account needs `wrangler kv namespace create`
npx wrangler deploy
npx wrangler secret put WANDERLOG_COOKIE  # connect.sid value from wanderlog.com
npx wrangler secret put AUTH_PASSWORD     # a long random password
```

`wrangler.jsonc` serves the Worker on `wanderlogmcp.dhammago.org` (a Custom Domain, which needs
the zone in the same Cloudflare account) and on workers.dev.

Then in claude.ai: Settings → Connectors → Add custom connector → `https://<host>/mcp`.

## Local test

```bash
printf 'WANDERLOG_COOKIE=...\nAUTH_PASSWORD=test\n' > .dev.vars   # gitignored
npx wrangler dev --local-upstream 127.0.0.1:8787
```

Use `http://127.0.0.1:8787` (not `localhost`): the OAuth provider accepts plain http only on a
loopback address.
