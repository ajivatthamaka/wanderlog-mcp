/**
 * The sign-in page claude.ai sends the owner to when the connector is added.
 *
 * There is a single user: whoever knows AUTH_PASSWORD (a Worker secret). The page
 * shows which app asks for access, takes the password, and hands the request back
 * to the OAuth provider, which issues claude.ai a token. Wrong passwords are
 * counted in KV and lock the page for an hour after MAX_FAILURES.
 */
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export type AuthEnv = {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  AUTH_PASSWORD?: string;
};

const MAX_FAILURES = 10;
const FORM_TTL_MS = 10 * 60 * 1000;
const enc = new TextEncoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(`wanderlog-mcp-form:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function sign(secret: string, payload: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload));
  return b64url(sig);
}

async function verify(secret: string, payload: string, sig: string): Promise<boolean> {
  try {
    return await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      fromB64url(sig) as Uint8Array<ArrayBuffer>,
      enc.encode(payload),
    );
  } catch {
    return false;
  }
}

async function passwordMatches(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  // Workers-only extension of SubtleCrypto.
  return (
    crypto.subtle as unknown as { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }
  ).timingSafeEqual(a, b);
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(body: string, status = 200): Response {
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Wanderlog MCP</title>
<style>
body{font-family:system-ui,sans-serif;background:#f6f5f2;color:#222;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{background:#fff;padding:2rem;border-radius:12px;box-shadow:0 2px 12px #0001;max-width:380px;width:90%}
h1{font-size:1.2rem;margin:0 0 .5rem}p{line-height:1.5}
input{width:100%;box-sizing:border-box;padding:.6rem;font-size:1rem;margin:.5rem 0 1rem;border:1px solid #ccc;border-radius:6px}
button{width:100%;padding:.7rem;font-size:1rem;background:#1f6f5c;color:#fff;border:0;border-radius:6px;cursor:pointer}
.err{color:#b00020}
</style></head><body><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai https://claude.com; frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function lockKey(): string {
  return `authfail:${new Date().toISOString().slice(0, 13)}`; // per UTC hour
}

async function failures(env: AuthEnv): Promise<number> {
  return Number((await env.OAUTH_KV.get(lockKey())) ?? "0");
}

async function form(env: AuthEnv, authRequest: AuthRequest, error?: string): Promise<Response> {
  const client = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  const name = client?.clientName ?? "Ứng dụng không rõ tên";
  const payload = b64url(enc.encode(JSON.stringify({ r: authRequest, t: Date.now() })));
  const sig = await sign(env.AUTH_PASSWORD!, payload);
  return page(
    `<h1>Kết nối Wanderlog MCP</h1>
<p><b>${esc(name)}</b> muốn dùng tài khoản Wanderlog qua máy chủ này.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/authorize">
<input type="hidden" name="p" value="${payload}"><input type="hidden" name="s" value="${sig}">
<label>Mật khẩu<input type="password" name="password" autocomplete="current-password" autofocus required></label>
<button type="submit">Cho phép</button>
</form>`,
    error ? 401 : 200,
  );
}

export const authHandler: ExportedHandler<AuthEnv> = {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response("wanderlog-mcp: ok\n", { headers: { "Content-Type": "text/plain" } });
    }
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });

    if (!env.AUTH_PASSWORD) {
      return page(`<h1>Chưa cài mật khẩu</h1><p>Máy chủ chưa có secret AUTH_PASSWORD.</p>`, 503);
    }
    if ((await failures(env)) >= MAX_FAILURES) {
      return page(`<h1>Tạm khóa</h1><p>Nhập sai quá nhiều lần. Thử lại sau một giờ.</p>`, 429);
    }

    if (request.method === "GET") {
      let authRequest: AuthRequest;
      try {
        authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      } catch {
        return page(`<h1>Yêu cầu không hợp lệ</h1>`, 400);
      }
      if (!authRequest.clientId) return page(`<h1>Yêu cầu không hợp lệ</h1>`, 400);
      return form(env, authRequest);
    }

    if (request.method === "POST") {
      const data = await request.formData();
      const payload = String(data.get("p") ?? "");
      const sig = String(data.get("s") ?? "");
      const password = String(data.get("password") ?? "");
      if (!(await verify(env.AUTH_PASSWORD, payload, sig))) {
        return page(`<h1>Yêu cầu không hợp lệ</h1>`, 400);
      }
      const { r: authRequest, t } = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as {
        r: AuthRequest;
        t: number;
      };
      if (Date.now() - t > FORM_TTL_MS) {
        return page(
          `<h1>Hết hạn</h1><p>Trang đã mở quá lâu. Hãy kết nối lại từ claude.ai.</p>`,
          400,
        );
      }
      if (!(await passwordMatches(password, env.AUTH_PASSWORD))) {
        const key = lockKey();
        const n = (await failures(env)) + 1;
        await env.OAUTH_KV.put(key, String(n), { expirationTtl: 7200 });
        await new Promise((r) => setTimeout(r, 1000));
        return form(env, authRequest, "Sai mật khẩu.");
      }
      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: authRequest,
        userId: "owner",
        metadata: { label: "owner" },
        scope: authRequest.scope,
        props: { user: "owner" },
      });
      return Response.redirect(redirectTo, 302);
    }

    return new Response("Method not allowed", { status: 405 });
  },
};
