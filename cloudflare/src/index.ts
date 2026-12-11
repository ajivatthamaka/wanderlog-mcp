/**
 * Wanderlog MCP as a remote MCP server on Cloudflare Workers.
 *
 * - OAuthProvider guards /mcp: claude.ai registers itself, the owner signs in once on
 *   /authorize with AUTH_PASSWORD, and every MCP call then carries an OAuth token.
 * - Each MCP session runs in a Durable Object (WanderlogMCP), which keeps the ShareDB
 *   WebSockets to Wanderlog open between tool calls, as the Node server does.
 * - The Wanderlog cookie is the Worker secret WANDERLOG_COOKIE. It is never sent by
 *   the client and never appears in a URL.
 */
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpAgent } from "agents/mcp";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { normalizeCookie, parseLanguage, type Config } from "../../src/config.js";
import type { AppContext } from "../../src/context.js";
import { RestClient } from "../../src/transport/rest.js";
import { ShareDBPool } from "../../src/transport/sharedb.js";
import { TripCache } from "../../src/cache/trip-cache.js";
import { buildServer } from "../../src/server.js";
import { authHandler } from "./auth.js";

type Env = {
  MCP_OBJECT: DurableObjectNamespace;
  OAUTH_KV: KVNamespace;
  WANDERLOG_COOKIE?: string;
  AUTH_PASSWORD?: string;
  WANDERLOG_LANGUAGE?: string;
  WANDERLOG_DEFAULT_CURRENCY?: string;
};

/** Tools left out of the cloud server. delete_trip relies on a local backup file, which a Worker cannot keep. */
const DISABLED_TOOLS = ["wanderlog_delete_trip"];

/** Close the Wanderlog sockets after this long without a tool call, so the Durable Object can sleep. */
const IDLE_MS = 5 * 60 * 1000;

/** The only redirect URIs a client may register with: claude.ai's connector callback. */
const ALLOWED_REDIRECTS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

export class WanderlogMCP extends McpAgent<Env> {
  private appCtx?: AppContext;
  private lastUsed = Date.now();
  private idleTimer?: ReturnType<typeof setInterval>;

  server: Promise<McpServer> = Promise.resolve().then(() => this.build());

  async init(): Promise<void> {}

  private build(): McpServer {
    const config: Config = {
      cookieHeader: this.env.WANDERLOG_COOKIE ? normalizeCookie(this.env.WANDERLOG_COOKIE) : "",
      baseUrl: "https://wanderlog.com",
      wsBaseUrl: "wss://wanderlog.com",
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
      language: parseLanguage(this.env.WANDERLOG_LANGUAGE),
      defaultCurrency: this.env.WANDERLOG_DEFAULT_CURRENCY,
      backupDir: "/tmp/wanderlog-backups",
    };
    const rest = new RestClient(config);
    const pool = new ShareDBPool(config);
    const tripCache = new TripCache(rest, pool);
    // authenticated stays false: the first tool call checks the cookie (ensureAuthenticated).
    const ctx: AppContext = { config, rest, pool, tripCache, authenticated: false };
    this.appCtx = ctx;
    this.trackActivity(rest);
    this.trackActivity(tripCache);

    // buildServer comes from ../src, whose MCP SDK types resolve to the root package; at
    // bundle time wrangler.jsonc points both at one copy.
    const server = buildServer(ctx) as unknown as McpServer;
    const tools = (server as unknown as { _registeredTools: Record<string, { disable(): void }> })
      ._registeredTools;
    for (const name of DISABLED_TOOLS) tools[name]?.disable();
    return server;
  }

  /** Every call into the Wanderlog clients counts as activity and (re)starts the idle check. */
  private trackActivity(target: object): void {
    const proto = Object.getPrototypeOf(target) as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(proto)) {
      const fn = proto[key];
      if (key === "constructor" || typeof fn !== "function") continue;
      (target as Record<string, unknown>)[key] = (...args: unknown[]) => {
        this.touch();
        return (fn as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
  }

  private touch(): void {
    this.lastUsed = Date.now();
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      if (Date.now() - this.lastUsed < IDLE_MS) return;
      this.appCtx?.tripCache.clear();
      this.appCtx?.pool.closeAll();
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }, 60_000);
  }
}

function makeProvider(origin: string): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: WanderlogMCP.serve("/mcp") as never,
    defaultHandler: authHandler as never,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    accessTokenTTL: 3600,
    refreshTokenTTL: 30 * 24 * 3600,
    resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Wanderlog MCP" },
    clientRegistrationCallback({ clientMetadata }) {
      const uris = clientMetadata.redirect_uris;
      const ok =
        Array.isArray(uris) &&
        uris.length > 0 &&
        uris.every((u) => ALLOWED_REDIRECTS.includes(String(u)));
      if (!ok) {
        return {
          code: "invalid_redirect_uri",
          description: "This server only accepts claude.ai as a client.",
          status: 400,
        };
      }
    },
  });
}

// The resource identifier tokens are bound to is the host's own /mcp URL, so the same
// Worker serves the custom domain and the workers.dev test address.
const providers = new Map<string, OAuthProvider<Env>>();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    const origin = loopback ? url.origin : `https://${url.host}`;
    let provider = providers.get(origin);
    if (!provider) {
      provider = makeProvider(origin);
      if (providers.size < 8) providers.set(origin, provider);
    }
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
