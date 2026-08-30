/**
 * Tiny test app used to generate REAL network traces with planted, causal
 * bugs. Pure Node `http` -- no npm dependencies, so `tsc` is all you need
 * to build it and plain `node` to run it.
 *
 * Flow simulated (a typical session-dependent app):
 *   POST /login             -> issues session_id (cookie) + access token (TTL)
 *   GET  /profile            -> requires valid access token, returns profile + profile_version
 *   POST /session/refresh     -> refreshes access token using session cookie
 *   GET  /data                 -> requires access token + profile_version, returns data + context blob
 *   POST /checkout              -> requires access token + X-Client-Context header (set from /data)
 *
 * Five bug scenarios toggle with header: X-Bug-Scenario: <name>
 *   token_early_expiry   - access token TTL is silently shorter than the client expects
 *   cookie_dropped       - /session/refresh response "forgets" to re-send the session cookie
 *   race_condition       - a concurrent profile update mutates profile_version mid-flow
 *   header_stripped      - a "middleware" strips X-Client-Context on the way to /checkout
 *   hard_case            - /login sets a session with clock skew; failure only surfaces
 *                           several hops later at /checkout
 */

import * as http from "http";
import { randomUUID } from "crypto";
import { URL } from "url";

// ---------------------------------------------------------------- state ---

interface SessionInfo {
  created: number;
  ttl: number;
  valid: boolean;
}

interface TokenInfo {
  sessionId: string;
  expiresAt: number;
}

const sessions = new Map<string, SessionInfo>();
const tokens = new Map<string, TokenInfo>();
const profileState = { version: 1, name: "Ada Lovelace" };

const NORMAL_TOKEN_TTL = 300; // seconds
const SHORT_TOKEN_TTL = 2; // used by token_early_expiry bug

let raceThreadStarted = false;

function now(): number {
  return Date.now() / 1000;
}

function startRaceConditionWriter(): void {
  // Simulate a real concurrent background job (e.g. another user/service
  // editing the same profile) mutating profile_version independently of
  // any request in our flow, for a couple of seconds.
  if (raceThreadStarted) return;
  raceThreadStarted = true;

  const end = now() + 2.5;
  const tick = () => {
    if (now() >= end) return;
    profileState.version += 1;
    const delay = 30 + Math.random() * 60; // ms
    setTimeout(tick, delay);
  };
  setTimeout(tick, 30 + Math.random() * 60);
}

// --------------------------------------------------------------- helpers --

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk: Buffer | string) => (raw += chunk));
    req.on("end", () => {
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(undefined);
      }
    });
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "X-Server-Time": String(now()),
    ...extraHeaders,
  });
  res.end(payload);
}

function setCookieHeader(name: string, value: string): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly`;
}

function validToken(authHeader: string | undefined): TokenInfo | null {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice("Bearer ".length);
  const info = tokens.get(token);
  if (!info) return null;
  if (info.expiresAt < now()) return null;
  return info;
}

// ---------------------------------------------------------------- routes --

async function handleLogin(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  bugScenario: string
): Promise<void> {
  const sessionId = randomUUID();

  // hard_case: subtle -- session is created but marked with a
  // slightly-in-the-past "created" timestamp (simulating clock skew on the
  // auth server). Nothing downstream fails yet -- this is the root cause
  // that will only surface at /checkout, several hops later.
  const created = bugScenario === "hard_case" ? now() - 250 : now();

  sessions.set(sessionId, { created, ttl: NORMAL_TOKEN_TTL, valid: true });

  if (bugScenario === "race_condition") {
    startRaceConditionWriter();
  }

  const token = randomUUID();
  const tokenTtl = bugScenario === "token_early_expiry" ? SHORT_TOKEN_TTL : NORMAL_TOKEN_TTL;
  tokens.set(token, { sessionId, expiresAt: now() + tokenTtl });

  sendJson(res, 200, { token, expires_in: tokenTtl }, {
    "Set-Cookie": setCookieHeader("session_id", sessionId),
  });
}

async function handleRefresh(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  bugScenario: string
): Promise<void> {
  const cookieHeader = req.headers.cookie;
  const cookies = parseCookies(Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader);
  const sessionId = cookies["session_id"];
  const session = sessionId ? sessions.get(sessionId) : undefined;

  if (!sessionId || !session || !session.valid) {
    sendJson(res, 401, { error: "invalid_session" });
    return;
  }

  // Rotate session on every refresh (common real-world pattern), but the
  // session's *absolute age* should track back to the original login -- a
  // rotated session isn't a brand new session.
  const originalCreated = session.created;
  session.valid = false;

  const newSessionId = randomUUID();
  sessions.set(newSessionId, { created: originalCreated, ttl: NORMAL_TOKEN_TTL, valid: true });

  const newToken = randomUUID();
  tokens.set(newToken, { sessionId: newSessionId, expiresAt: now() + NORMAL_TOKEN_TTL });

  if (bugScenario === "cookie_dropped") {
    // BUG: refresh rotates the session server-side and succeeds, but the
    // response "forgets" to re-send the new session cookie (e.g. a
    // redirect in a real app strips Set-Cookie). The client keeps sending
    // the now-invalidated old session_id on the NEXT refresh, which will
    // fail two hops downstream.
    sendJson(res, 200, { token: newToken, expires_in: NORMAL_TOKEN_TTL });
  } else {
    sendJson(res, 200, { token: newToken, expires_in: NORMAL_TOKEN_TTL }, {
      "Set-Cookie": setCookieHeader("session_id", newSessionId),
    });
  }
}

async function handleProfile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  bugScenario: string
): Promise<void> {
  const info = validToken(req.headers["authorization"] as string | undefined);
  if (!info) {
    sendJson(res, 401, { error: "token_expired_or_invalid" });
    return;
  }

  if (bugScenario === "race_condition" && Math.random() < 0.5) {
    profileState.version += 1;
  }

  sendJson(res, 200, { name: profileState.name, profile_version: profileState.version });
}

async function handleData(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL
): Promise<void> {
  const info = validToken(req.headers["authorization"] as string | undefined);
  if (!info) {
    sendJson(res, 401, { error: "token_expired_or_invalid" });
    return;
  }

  const clientVersionRaw = url.searchParams.get("profile_version");
  const clientVersion = clientVersionRaw !== null ? Number(clientVersionRaw) : NaN;

  if (clientVersion !== profileState.version) {
    sendJson(res, 409, {
      error: "profile_version_mismatch",
      client_version: Number.isNaN(clientVersion) ? null : clientVersion,
      server_version: profileState.version,
    });
    return;
  }

  sendJson(res, 200, { items: ["a", "b", "c"], context: randomUUID() });
}

async function handleCheckout(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  bugScenario: string
): Promise<void> {
  const info = validToken(req.headers["authorization"] as string | undefined);
  if (!info) {
    sendJson(res, 401, { error: "token_expired_or_invalid" });
    return;
  }

  const session = sessions.get(info.sessionId);

  if (bugScenario === "hard_case" && session) {
    // The real root cause (clock-skewed session created in /login) finally
    // surfaces here: session is treated as "stale" once its apparent age
    // exceeds a policy threshold, even though the token itself is still
    // technically valid.
    const age = now() - session.created;
    if (age > 240) {
      sendJson(res, 401, { error: "session_stale_reauth_required" });
      return;
    }
  }

  let context = req.headers["x-client-context"] as string | undefined;

  if (bugScenario === "header_stripped") {
    // BUG: simulate a proxy/middleware stripping a custom header on the
    // path to checkout specifically.
    context = undefined;
  }

  if (!context) {
    sendJson(res, 400, { error: "missing_client_context" });
    return;
  }

  sendJson(res, 200, { status: "ok", order_id: randomUUID() });
}

// ---------------------------------------------------------------- server --

const server = http.createServer(async (req, res) => {
  const bugScenario = (req.headers["x-bug-scenario"] as string | undefined) ?? "none";
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";

  try {
    if (method === "POST" && path === "/login") {
      return await handleLogin(req, res, bugScenario);
    }
    if (method === "POST" && path === "/session/refresh") {
      return await handleRefresh(req, res, bugScenario);
    }
    if (method === "GET" && path === "/profile") {
      return await handleProfile(req, res, bugScenario);
    }
    if (method === "GET" && path === "/data") {
      return await handleData(req, res, url);
    }
    if (method === "POST" && path === "/checkout") {
      return await handleCheckout(req, res, bugScenario);
    }
    sendJson(res, 404, { error: "not_found" });
  } catch (err) {
    sendJson(res, 500, { error: "internal_error", detail: String(err) });
  }
});

const PORT = 5050;
server.listen(PORT, () => {
  console.log(`network-causal-debug test app listening on http://127.0.0.1:${PORT}`);
});
