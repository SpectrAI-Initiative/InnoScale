import process from "node:process";
import { Buffer } from "node:buffer";
import { URL, URLSearchParams } from "node:url";
import console from "node:console";
import http from "node:http";
import crypto from "node:crypto";

const PORT = Number(process.env.MOCK_OIDC_PORT || 8280);
const ISSUER = process.env.MOCK_OIDC_ISSUER || "http://localhost:3016/auth/realms/innoscale";
const INTERNAL_BASE = process.env.MOCK_OIDC_INTERNAL_BASE || `http://mock-oidc:${PORT}`;
const REALM_PREFIX = "/realms/innoscale";

const PRESETS = {
  alice: { sub: "mock-alice", email: "alice@mock.local", name: "Alice" },
  bob: { sub: "mock-bob", email: "bob@mock.local", name: "Bob" },
  charlie: { sub: "mock-charlie", email: "charlie@mock.local", name: "Charlie" },
  admin: { sub: "mock-admin", email: "admin@mock.local", name: "Admin" },
};

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const publicJwk = {
  ...publicKey.export({ format: "jwk" }),
  kid: "mock-oidc-key-1",
  alg: "RS256",
  use: "sig",
};

const codes = new Map();
const accessTokens = new Map();

function pruneExpired() {
  const now = Date.now();
  for (const [key, val] of codes) {
    if (val.expiresAt <= now) codes.delete(key);
  }
  for (const [key, val] of accessTokens) {
    if (val.expiresAt <= now) accessTokens.delete(key);
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function base64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function signIdToken(claims) {
  const header = base64urlJson({ alg: "RS256", typ: "JWT", kid: "mock-oidc-key-1" });
  const payload = base64urlJson(claims);
  const input = `${header}.${payload}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(input, "utf8"), privateKey).toString("base64url");
  return `${input}.${sig}`;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function readFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
    });
    req.on("error", reject);
  });
}

function resolveUser(preset, customEmail) {
  if (preset && PRESETS[preset]) {
    return PRESETS[preset];
  }
  const email = String(customEmail ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
    return null;
  }
  const hash = crypto.createHash("sha256").update(email).digest("hex").slice(0, 16);
  const localPart = email.split("@")[0] || "User";
  const name = localPart.slice(0, 1).toUpperCase() + localPart.slice(1, 32);
  return { sub: `mock-${hash}`, email, name };
}

function isAllowedRedirectUri(raw) {
  try {
    const url = new URL(raw);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
      url.pathname === "/api/auth/oidc/callback"
    );
  } catch {
    return false;
  }
}

function renderPickerHtml(params) {
  const hidden = ["client_id", "redirect_uri", "state", "nonce", "code_challenge", "code_challenge_method"]
    .map((key) => `<input type="hidden" name="${key}" value="${escapeHtml(params.get(key) ?? "")}">`)
    .join("\n        ");
  const hint = escapeHtml(params.get("login_hint") ?? "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>InnoScale 本地多用户 Mock 登录</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #f8fafc;
      color: #0f172a;
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 100vh;
    }
    .card {
      width: 100%;
      max-width: 380px;
      background: #fff;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      padding: 20px;
      box-shadow: 0 4px 16px rgba(15, 23, 42, 0.06);
    }
    h1 { font-size: 16px; margin: 0 0 6px; }
    p { font-size: 12px; color: #64748b; margin: 0 0 14px; line-height: 1.5; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 14px; }
    button {
      cursor: pointer;
      border-radius: 8px;
      border: 1px solid #cbd5e1;
      background: #f8fafc;
      color: #0f172a;
      padding: 10px 8px;
      font-size: 13px;
      font-weight: 500;
      text-align: left;
      transition: background 0.15s, border-color 0.15s;
    }
    button:hover { background: #eff6ff; border-color: #3b82f6; }
    button small { display: block; font-weight: 400; font-size: 11px; color: #64748b; margin-top: 2px; }
    .divider { border-top: 1px solid #e2e8f0; margin: 12px 0; }
    .custom-row { display: flex; gap: 8px; }
    input[type="email"] {
      flex: 1;
      min-width: 0;
      padding: 8px 10px;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      font-size: 13px;
    }
    .primary {
      background: #0f172a;
      color: #fff;
      border-color: #0f172a;
      padding: 8px 12px;
      white-space: nowrap;
    }
    .primary:hover { background: #1e293b; border-color: #1e293b; }
  </style>
</head>
<body>
  <div class="card">
    <h1>本地多用户 Mock 登录</h1>
    <p>选择测试账号一键登录（环境端口 :3016）</p>
    <form method="post" action="/auth/realms/innoscale/protocol/openid-connect/auth/submit">
      ${hidden}
      <div class="grid">
        <button type="submit" name="preset" value="alice">Alice<small>alice@mock.local</small></button>
        <button type="submit" name="preset" value="bob">Bob<small>bob@mock.local</small></button>
        <button type="submit" name="preset" value="charlie">Charlie<small>charlie@mock.local</small></button>
        <button type="submit" name="preset" value="admin">Admin<small>admin@mock.local</small></button>
      </div>
    </form>
    <div class="divider"></div>
    <form method="post" action="/auth/realms/innoscale/protocol/openid-connect/auth/submit">
      ${hidden}
      <div class="custom-row">
        <input type="email" name="custom_email" placeholder="自定义邮箱，如 dave@mock.local" value="${hint}" required>
        <button type="submit" class="primary">登录</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  pruneExpired();
  const url = new URL(req.url || "/", INTERNAL_BASE);
  const path = url.pathname;

  if (req.method === "GET" && path === `${REALM_PREFIX}/.well-known/openid-configuration`) {
    return sendJson(res, 200, {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
      token_endpoint: `${INTERNAL_BASE}${REALM_PREFIX}/protocol/openid-connect/token`,
      jwks_uri: `${INTERNAL_BASE}${REALM_PREFIX}/protocol/openid-connect/certs`,
      userinfo_endpoint: `${INTERNAL_BASE}${REALM_PREFIX}/protocol/openid-connect/userinfo`,
      end_session_endpoint: `${ISSUER}/protocol/openid-connect/logout`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
    });
  }

  if (req.method === "GET" && path === `${REALM_PREFIX}/protocol/openid-connect/certs`) {
    return sendJson(res, 200, { keys: [publicJwk] });
  }

  if (
    req.method === "GET" &&
    (path === `${REALM_PREFIX}/protocol/openid-connect/auth` ||
      path === `${REALM_PREFIX}/protocol/openid-connect/registrations`)
  ) {
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    if (!isAllowedRedirectUri(redirectUri)) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid redirect_uri");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "frame-ancestors 'self' http://localhost:3016 http://127.0.0.1:3016",
    });
    res.end(renderPickerHtml(url.searchParams));
    return;
  }

  if (req.method === "POST" && path === `${REALM_PREFIX}/protocol/openid-connect/auth/submit`) {
    const form = await readFormBody(req);
    const redirectUri = form.get("redirect_uri") || "";
    const state = form.get("state") || "";
    const clientId = form.get("client_id") || "";
    if (!isAllowedRedirectUri(redirectUri) || !state || !clientId) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid authorization request");
      return;
    }
    const user = resolveUser(form.get("preset"), form.get("custom_email"));
    if (!user) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid account selection");
      return;
    }
    const code = crypto.randomBytes(24).toString("base64url");
    codes.set(code, {
      sub: user.sub,
      email: user.email,
      name: user.name,
      nonce: form.get("nonce") || "",
      codeChallenge: form.get("code_challenge") || "",
      codeChallengeMethod: form.get("code_challenge_method") || "",
      redirectUri,
      clientId,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    const dest = new URL(redirectUri);
    dest.searchParams.set("code", code);
    dest.searchParams.set("state", state);
    res.writeHead(302, {
      Location: dest.toString(),
      "Cache-Control": "no-store",
    });
    res.end();
    return;
  }

  if (req.method === "POST" && path === `${REALM_PREFIX}/protocol/openid-connect/token`) {
    const form = await readFormBody(req);
    const code = form.get("code") || "";
    const entry = codes.get(code);
    codes.delete(code);
    if (!entry || entry.expiresAt <= Date.now()) {
      return sendJson(res, 400, { error: "invalid_grant" });
    }
    const redirectUri = form.get("redirect_uri") || "";
    const clientId = form.get("client_id") || "";
    if (redirectUri !== entry.redirectUri || clientId !== entry.clientId) {
      return sendJson(res, 400, { error: "invalid_grant" });
    }
    if (entry.codeChallenge) {
      const verifier = form.get("code_verifier") || "";
      const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
      if (challenge !== entry.codeChallenge) {
        return sendJson(res, 400, { error: "invalid_grant" });
      }
    }
    const iat = Math.floor(Date.now() / 1000);
    const idToken = signIdToken({
      iss: ISSUER,
      sub: entry.sub,
      aud: entry.clientId,
      azp: entry.clientId,
      iat,
      exp: iat + 600,
      ...(entry.nonce ? { nonce: entry.nonce } : {}),
      email: entry.email,
      email_verified: true,
      name: entry.name,
    });
    const accessToken = crypto.randomBytes(24).toString("base64url");
    accessTokens.set(accessToken, {
      sub: entry.sub,
      email: entry.email,
      email_verified: true,
      name: entry.name,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
    return sendJson(res, 200, {
      access_token: accessToken,
      id_token: idToken,
      token_type: "Bearer",
      expires_in: 600,
    });
  }

  if (req.method === "GET" && path === `${REALM_PREFIX}/protocol/openid-connect/userinfo`) {
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const info = accessTokens.get(token);
    if (!info || info.expiresAt <= Date.now()) {
      return sendJson(res, 401, { error: "invalid_token" });
    }
    return sendJson(res, 200, {
      sub: info.sub,
      email: info.email,
      email_verified: true,
      name: info.name,
    });
  }

  if (req.method === "GET" && path === `${REALM_PREFIX}/protocol/openid-connect/logout`) {
    const rawPostLogout = url.searchParams.get("post_logout_redirect_uri") || "/login";
    let location = "/login";
    try {
      const target = new URL(rawPostLogout, "http://localhost:3016");
      if (target.hostname === "localhost" || target.hostname === "127.0.0.1") {
        location = target.pathname + target.search;
      }
    } catch {
      location = "/login";
    }
    res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
    res.end();
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[mock-oidc] listening on 0.0.0.0:${PORT}, issuer=${ISSUER}`);
});
