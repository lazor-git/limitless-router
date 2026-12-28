// LimitlessRouter — anonymous OpenCode free-tier proxy that survives per-IP
// free-pool refusals (FreeUsageLimitError) by rotating egress identity.
// Runs on Bun (embedded in the opencode binary):
//   BUN_BE_BUN=1 /root/.opencode/bin/opencode /root/.config/opencode/limitless-router.js
// Listens on 127.0.0.1:18080, OpenAI-compatible /v1/chat/completions,
// /v1/messages, /v1/responses, /v1/models.
//
// Strategy per request (deadline LIMITLESS_MAX_WAIT_MS, default 30 min):
//   1. Try direct egress (the home IP's free bucket refills on its own).
//   2. On a free-pool 429/403, switch to Cloudflare WARP (usque MASQUE):
//      register a fresh identity, start its HTTP proxy, probe the exit IP,
//      burn IPs that are already exhausted or unchanged, and retry the chat
//      request through the new exit with a fresh shape-valid session id.
//   3. Periodically re-check direct egress; otherwise keep rotating until
//      the deadline, then surface the upstream refusal.
//
// Tor egress is intentionally not used for chat: Cloudflare resets large
// request uploads (~26 KB real client bodies) from Tor exits.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const PORT = Number(process.env.LIMITLESS_PORT || 18080);
const WARP_PORT = Number(process.env.LIMITLESS_WARP_PORT || 1090);
const USQUE = process.env.LIMITLESS_USQUE || "/root/.local/bin/usque";
const WARP_DIR = process.env.LIMITLESS_WARP_DIR || "/tmp/opencode/limitless-warp";
const UPSTREAM_CHAT = "https://opencode.ai/inference/openai/v1/chat/completions";
const UPSTREAM_MSG = "https://opencode.ai/inference/anthropic/v1/messages";
const UPSTREAM_RESP = "https://opencode.ai/inference/openai/v1/responses";
const LOG = "/tmp/opencode/limitless-router.log";
const MAX_WAIT_MS = Number(process.env.LIMITLESS_MAX_WAIT_MS || 30 * 60 * 1000);
const IP_SERVICE = "https://api.ipify.org";

function log(...a) {
  try { appendFileSync(LOG, `[${new Date().toISOString()}] ${a.map(String).join(" ")}\n`); } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- burned WARP exit IPs (persisted across restarts) ---
const BURNED_FILE = `${WARP_DIR}/burned.json`;
mkdirSync(WARP_DIR, { recursive: true });
let burnedIps = new Set();
try { burnedIps = new Set(JSON.parse(readFileSync(BURNED_FILE, "utf8"))); } catch {}
function burnIp(ip, why) {
  if (!ip || burnedIps.has(ip)) return;
  burnedIps.add(ip);
  try { writeFileSync(BURNED_FILE, JSON.stringify([...burnedIps])); } catch {}
  log(`burned exit ${ip} (${why})`);
}

// --- session ids: keep the client's 12-hex time prefix, fresh random tail ---
const ALNUM = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function randTail(n) {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => ALNUM[x % 62]).join("");
}
function freshSession(clientSid) {
  let prefix;
  if (clientSid && /^ses_[0-9a-f]{26}$/i.test(clientSid)) {
    prefix = clientSid.slice(4, 16);
  } else if (clientSid && clientSid.length >= 12) {
    prefix = clientSid.replace(/[^0-9a-f]/gi, "").slice(0, 12).padEnd(12, "0");
  } else {
    const enc = (~(Date.now() * 0x1000 + 1) & 0xffffffffffff).toString(16).padStart(12, "0");
    prefix = enc;
  }
  let tail = randTail(14);
  // gateway expects lowercase hex prefix + base62 tail (26 chars after ses_)
  return `ses_${prefix.toLowerCase()}${tail}`;
}

// --- model catalog: auto-discovered live from upstream, never hardcoded ---
// Preferred short aliases stay stable for existing client configs; every
// other live free model is exposed as "limitless-" + upstream id minus the
// trailing "-free" (e.g. limitless-jev-1.13 -> jev-1.13-free) and resolves
// through the same live matching.
const PREFERRED_ALIASES = {
  "limitless-deepseek": "deepseek-v4.1-flash-free",
  "limitless-muse": "muse-ember-1.1-free",
  "limitless-big-pickle": "big-pickle",
  "limitless-iceman": "iceman-free",
  "limitless-flint": "flint-v1.1-free",
  "limitless-hy4": "hy4-flash-free",
  "limitless-mimo": "mimo-v2.6-flash-free",
  "limitless-nemotron-lightning": "nemotron-3.5-lightning-free",
  "limitless-nemotron-vl": "nemotron-3.5-super-vl-free",
};
const PREFERRED_BY_UPSTREAM = new Map(Object.entries(PREFERRED_ALIASES).map(([a, u]) => [u, a]));
const UPSTREAM_MODELS = "https://opencode.ai/inference/openai/v1/models";
let liveFree = new Map(); // upstream id -> { name, limit }

const stripFree = (id) => (id.endsWith("-free") ? id.slice(0, -5) : id);
const aliasFor = (upstreamId) => PREFERRED_BY_UPSTREAM.get(upstreamId) || `limitless-${stripFree(upstreamId)}`;

async function refreshLiveModels() {
  const res = await fetch(UPSTREAM_MODELS, {
    headers: { Authorization: "Bearer public", "User-Agent": "opencode/latest/2.6.3/cli", Accept: "application/json" },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error("upstream models http " + res.status);
  const j = await res.json();
  const next = new Map();
  for (const m of j.data || []) {
    if (!m || typeof m.id !== "string") continue;
    const c = m.cost?.text || {};
    const zeroCost = c.input?.price === 0 && c.output?.price === 0;
    if (m.id.endsWith("-free") || m.id === "big-pickle" || zeroCost) {
      next.set(m.id, { name: m.name || m.id, limit: m.limit || null });
    }
  }
  if (next.size) {
    liveFree = next;
    log(`live free models: ${next.size} (${[...next.keys()].join(", ")})`);
  }
  return liveFree;
}

function resolveModel(name) {
  if (PREFERRED_ALIASES[name]) return PREFERRED_ALIASES[name];
  if (liveFree.has(name)) return name;
  const bare = name.startsWith("limitless-") ? name.slice("limitless-".length) : name;
  if (liveFree.has(bare)) return bare;
  if (liveFree.has(bare + "-free")) return bare + "-free";
  const hits = [...liveFree.keys()].filter(
    (id) => id.startsWith(bare) || stripFree(id).startsWith(bare)
  );
  if (hits.length === 1) return hits[0];
  return name; // unresolved: pass through, upstream error surfaces as-is
}

function buildModelsList() {
  const seen = new Set();
  const data = [];
  const push = (alias, meta) => {
    if (seen.has(alias)) return;
    seen.add(alias);
    data.push({ id: alias, object: "model", owned_by: "limitless", name: meta?.name ? `Limitless: ${meta.name}` : alias });
  };
  for (const [alias, upstreamId] of Object.entries(PREFERRED_ALIASES)) push(alias, liveFree.get(upstreamId));
  for (const [id, meta] of liveFree) push(aliasFor(id), meta);
  return { object: "list", data };
}

function buildHeaders(req, api) {
  const clientSid =
    req.headers.get("x-opencode-session-id") || req.headers.get("x-opencode-session") ||
    req.headers.get("x-session-affinity") || req.headers.get("x-session-id") || "";
  const sid = freshSession(clientSid);
  const h = {
    "Content-Type": "application/json",
    "Accept": req.headers.get("accept") || "*/*",
    "User-Agent": req.headers.get("user-agent") || "opencode/latest/2.6.3/cli",
    "x-opencode-client": req.headers.get("x-opencode-client") || "cli",
    "x-opencode-project": req.headers.get("x-opencode-project") || "cd31f2124f23b5c0556ebda23ab6bff6bdc91712",
    "x-opencode-session": sid,
    "x-opencode-session-id": sid,
    "x-session-affinity": sid,
    "x-session-id": sid,
  };
  if (api === "messages") {
    h["x-api-key"] = "public";
    h["anthropic-version"] = req.headers.get("anthropic-version") || "2023-06-01";
  } else {
    h["Authorization"] = "Bearer public";
  }
  return { headers: h, sid };
}

// --- WARP (usque MASQUE) management ---
let warpProc = null;
let warpDir = null;
let warpIp = null;
let warpBusy = false; // rotations are serialized across concurrent requests

async function probeExitIp(proxyUrl, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const r = await fetch(IP_SERVICE, { proxy: proxyUrl, signal: AbortSignal.timeout(10000) });
      if (r.ok) {
        const ip = (await r.text()).trim();
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
        lastErr = "bad ip body";
      } else lastErr = "http " + r.status;
    } catch (e) { lastErr = String(e?.message || e); }
    await sleep(1200);
  }
  throw new Error("exit probe failed: " + lastErr);
}

function stopWarp() {
  try { warpProc?.kill(); } catch {}
  warpProc = null;
  if (warpDir) { try { rmSync(warpDir, { recursive: true, force: true }); } catch {} warpDir = null; }
}

async function registerWarpOnce() {
  const dir = `${WARP_DIR}/r${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  mkdirSync(dir, { recursive: true });
  const cfg = `${dir}/config.json`;
  const reg = Bun.spawn([USQUE, "-c", cfg, "register", "-a"], { stdout: "pipe", stderr: "pipe" });
  const rc = await reg.exited;
  if (rc !== 0 || !existsSync(cfg)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    throw new Error(`usque register rc=${rc}`);
  }
  return { dir, cfg };
}

// Rotate to a fresh WARP exit whose IP is not burned and not the previous IP.
// Returns the proxy URL, or null when no usable exit could be established
// within the deadline. Caller must hold warpBusy serialization via withWarpLock.
async function rotateWarp(deadline) {
  const prevIp = warpIp;
  stopWarp();
  let lastErr = "";
  for (let tries = 0; tries < 4 && Date.now() < deadline - 5000; tries++) {
    let reg;
    try {
      reg = await registerWarpOnce();
    } catch (e) {
      lastErr = String(e?.message || e);
      log("warp register failed:", lastErr);
      await sleep(5000);
      continue;
    }
    warpDir = reg.dir;
    warpProc = Bun.spawn(
      [USQUE, "-c", reg.cfg, "http-proxy", "-b", "127.0.0.1", "-p", String(WARP_PORT)],
      { stdout: "ignore", stderr: "ignore" }
    );
    const proxyUrl = `http://127.0.0.1:${WARP_PORT}`;
    let ip;
    try {
      ip = await probeExitIp(proxyUrl, Math.min(45000, Math.max(5000, deadline - Date.now())));
    } catch (e) {
      lastErr = String(e?.message || e);
      log("warp exit probe failed:", lastErr);
      stopWarp();
      continue;
    }
    warpIp = ip;
    if (burnedIps.has(ip)) {
      log(`warp exit ${ip} already burned, re-registering`);
      stopWarp();
      warpIp = null;
      continue;
    }
    if (prevIp && ip === prevIp) {
      log(`warp exit unchanged (${ip}), re-registering`);
      stopWarp();
      warpIp = null;
      continue;
    }
    log(`warp ready exit=${ip} after ${tries + 1} registration(s)`);
    return proxyUrl;
  }
  log("warp rotation exhausted:", lastErr);
  return null;
}

// Serialize rotations: concurrent chat requests share one warp child process.
let warpLock = Promise.resolve();
function withWarpLock(fn) {
  const run = warpLock.then(fn, fn);
  warpLock = run.catch(() => {});
  return run;
}

function isFreePoolRefusal(status, text) {
  if (status === 429) return true;
  if (status === 403 && /FreeUsageLimit/i.test(text || "")) return true;
  return false;
}

async function forward(req, api, upstreamUrl) {
  let body;
  try { body = JSON.parse(await req.text()); }
  catch { return new Response(JSON.stringify({ error: { message: "invalid json" } }), { status: 400, headers: { "content-type": "application/json" } }); }

  if (typeof body.model === "string") {
    if (liveFree.size === 0) { try { await refreshLiveModels(); } catch {} }
    body.model = resolveModel(body.model);
  }
  if (api === "chat") body.stream = true;
  const payload = JSON.stringify(body);

  const deadline = Date.now() + MAX_WAIT_MS;
  let viaWarp = false;
  let proxyUrl = null;
  let attempt = 0;
  let directDelay = 5000;
  let lastRefusal = null;

  const tryOnce = async (useProxy) => {
    const { headers } = buildHeaders(req, api);
    const opts = { method: "POST", headers, body: payload, signal: AbortSignal.timeout(16 * 60 * 1000) };
    if (useProxy) opts.proxy = useProxy;
    return fetch(upstreamUrl, opts);
  };

  while (true) {
    if (req.signal?.aborted) return new Response("aborted", { status: 499 });
    attempt++;
    let res = null;
    let fetchErr = null;
    try {
      res = await tryOnce(viaWarp ? proxyUrl : null);
    } catch (e) {
      fetchErr = e;
      log(`fetch error attempt=${attempt} viaWarp=${viaWarp}:`, e?.message || e);
    }

    if (res && res.status === 200) {
      log(`upstream 200 attempt=${attempt} viaWarp=${viaWarp} ip=${viaWarp ? warpIp : "direct"}`);
      const out = new Headers();
      const ct = res.headers.get("content-type");
      if (ct) out.set("content-type", ct);
      return new Response(res.body, { status: 200, headers: out });
    }

    if (res && !isFreePoolRefusal(res.status, "")) {
      // Non-quota upstream error (4xx/5xx other than free-pool 403): pass through.
      // 429 is handled below; peek body only for 403 classification already done.
      if (res.status !== 429) {
        const text = await res.text().catch(() => "");
        if (isFreePoolRefusal(res.status, text)) {
          lastRefusal = { status: res.status, text, headers: res.headers };
        } else {
          const out = new Headers();
          const ct = res.headers.get("content-type");
          if (ct) out.set("content-type", ct);
          return new Response(text, { status: res.status, headers: out });
        }
      }
    }

    if (res && res.status === 429) {
      lastRefusal = { status: 429, text: await res.text().catch(() => ""), headers: res.headers };
    }
    if (fetchErr && viaWarp && warpIp) burnIp(warpIp, "warp fetch error");

    const retryAfter = lastRefusal ? Number(lastRefusal.headers?.get("retry-after")) || 0 : 0;
    log(`refusal attempt=${attempt} viaWarp=${viaWarp} status=${res?.status ?? "err"} retry-after=${retryAfter}`);

    if (Date.now() + 5000 >= deadline) break;

    if (!viaWarp) {
      // Direct pool drained: rotate to a fresh WARP exit and retry there.
      proxyUrl = await withWarpLock(() => rotateWarp(deadline));
      if (proxyUrl) { viaWarp = true; continue; }
      // No warp available (registration failing): wait and retry direct.
      log(`warp unavailable, direct retry in ${Math.round(directDelay / 1000)}s`);
      await sleep(directDelay);
      directDelay = Math.min(60000, directDelay * 2);
      continue;
    }

    // Via WARP and refused: burn this exit, then either rotate again or
    // re-check direct (its bucket may have refilled meanwhile).
    if (warpIp) burnIp(warpIp, "free-pool refusal via warp");
    if (attempt % 4 === 0) {
      viaWarp = false;
      log(`direct recheck in ${Math.round(directDelay / 1000)}s`);
      await sleep(directDelay);
      directDelay = Math.min(60000, directDelay * 2);
      continue;
    }
    proxyUrl = await withWarpLock(() => rotateWarp(deadline));
    if (!proxyUrl) {
      viaWarp = false;
      await sleep(directDelay);
      directDelay = Math.min(60000, directDelay * 2);
    }
  }

  const text = lastRefusal?.text || JSON.stringify({ error: { type: "proxy_error", message: "upstream free pool exhausted; retry later" } });
  const retryAfter = lastRefusal ? Number(lastRefusal.headers?.get("retry-after")) || 0 : 0;
  return new Response(text, {
    status: lastRefusal?.status || 429,
    headers: { "content-type": "application/json", "retry-after": String(retryAfter || 60) },
  });
}

// Free the warp port from any stale usque left by earlier probes/restarts.
try { execFileSync("fuser", ["-k", `${WARP_PORT}/tcp`], { timeout: 5000, stdio: "ignore" }); } catch {}

refreshLiveModels().catch((e) => log("live model refresh failed:", e?.message || e));
setInterval(() => { refreshLiveModels().catch((e) => log("live model refresh failed:", e?.message || e)); }, 15 * 60 * 1000);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  idleTimeout: 255,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/health") return new Response("ok");
    if (u.pathname === "/debug/warp-rotate") {
      // Test/maintenance: force one WARP rotation, report the exit. No chat quota spent.
      try {
        const proxyUrl = await withWarpLock(() => rotateWarp(Date.now() + 120000));
        return Response.json({ ok: !!proxyUrl, ip: warpIp, burned: [...burnedIps] });
      } catch (e) {
        return Response.json({ ok: false, error: String(e?.message || e), burned: [...burnedIps] });
      }
    }
    if (u.pathname === "/v1/models" && req.method === "GET") {
      if (liveFree.size === 0) { try { await refreshLiveModels(); } catch {} }
      return new Response(JSON.stringify(buildModelsList()), { headers: { "content-type": "application/json" } });
    }
    if (u.pathname === "/v1/chat/completions" && req.method === "POST") return forward(req, "chat", UPSTREAM_CHAT);
    if (u.pathname === "/v1/messages" && req.method === "POST") return forward(req, "messages", UPSTREAM_MSG);
    if (u.pathname === "/v1/responses" && req.method === "POST") return forward(req, "responses", UPSTREAM_RESP);
    return new Response("not found", { status: 404 });
  },
});
log("LimitlessRouter listening on", PORT);
console.log("LimitlessRouter listening on http://127.0.0.1:" + PORT);
