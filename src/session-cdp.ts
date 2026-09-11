import { spawn, ChildProcess } from "node:child_process";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { ApiEndpoint } from "./types.js";

// ─── CDP client ───────────────────────────────────────────────────────────────

type CdpMessage =
  | { id: number; result: Record<string, unknown> }
  | { id: number; error: { message: string } }
  | { method: string; params: unknown };

class CdpClient {
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Array<(p: unknown) => void>>();

  constructor(private ws: WebSocket) {
    ws.addEventListener("message", ({ data }) => {
      let msg: CdpMessage;
      try { msg = JSON.parse(data as string) as CdpMessage; } catch { return; }

      if ("id" in msg) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if ("error" in msg) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result ?? {});
      } else if ("method" in msg) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(event: string, fn: (p: unknown) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }

  once(event: string, fn: (p: unknown) => void): void {
    const wrapper = (p: unknown) => {
      fn(p);
      const list = this.listeners.get(event) ?? [];
      const i = list.indexOf(wrapper);
      if (i !== -1) list.splice(i, 1);
    };
    this.on(event, wrapper);
  }

  close(): void { this.ws.close(); }
}

// ─── State ────────────────────────────────────────────────────────────────────

const SKIP_EXTENSIONS = new Set([
  ".js", ".css", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico",
  ".woff", ".woff2", ".ttf", ".eot", ".mp4", ".webp", ".avif",
]);

const SKIP_HOSTS = ["google-analytics.com", "googletagmanager.com", "hotjar.com", "segment.com"];

export const state = {
  proc:           null as ChildProcess | null,
  cdp:            null as CdpClient | null,
  port:           null as number | null,
  endpoints:      new Map<string, ApiEndpoint>(),
  capturing:      false,
  targetOrigin:   null as string | null,
  sessionCookies: [] as Array<{ name: string; value: string }>,
  sessionStorage: {} as Record<string, string>,
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function findChrome(): string {
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error("Chrome/Chromium not found. Install Google Chrome in a standard location.");
}

// Only allow http/https — blocks file://, javascript:, data:, etc.
function validateUrl(raw: string): URL {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error(`Invalid URL: ${raw}`); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`URL must use http or https (got ${parsed.protocol})`);
  }
  return parsed;
}

function fetchJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    // url is always http://127.0.0.1:<port>/... — constructed internally, never from user input
    http.get(url, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => { body += c.toString(); });
      res.on("end", () => { try { resolve(JSON.parse(body) as T); } catch (e) { reject(e); } });
    }).on("error", reject);
  });
}

async function waitForCdp(port: number): Promise<void> {
  for (let i = 0; i < 25; i++) {
    try {
      await fetchJson(`http://127.0.0.1:${port}/json/version`);
      return;
    } catch {
      await new Promise(r => setTimeout(r, 200));
    }
  }
  throw new Error("Chrome CDP did not become reachable within 5 s");
}

async function connectToPage(port: number): Promise<CdpClient> {
  const targets = await fetchJson<Array<{ type: string; webSocketDebuggerUrl: string }>>(
    `http://127.0.0.1:${port}/json`
  );
  const page = targets.find(t => t.type === "page");
  if (!page?.webSocketDebuggerUrl) throw new Error("No page target found");

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    ws.addEventListener("open", () => resolve(new CdpClient(ws)));
    ws.addEventListener("error", (e) => reject(new Error(`CDP WebSocket error: ${String(e)}`)));
  });
}

function shouldCapture(url: URL): boolean {
  if (SKIP_HOSTS.some(h => url.hostname.includes(h))) return false;
  const ext = url.pathname.slice(url.pathname.lastIndexOf(".")).toLowerCase();
  return !SKIP_EXTENSIONS.has(ext);
}

function parseBody(body: string | null): unknown {
  if (!body) return null;
  try { return JSON.parse(body); } catch { return body; }
}

function endpointKey(method: string, pathname: string): string {
  const n = pathname
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "/{uuid}")
    .replace(/\/\d+/g, "/{id}");
  return `${method.toUpperCase()} ${n}`;
}

// Translates Playwright-style locators to JS DOM expressions.
// All user values go through JSON.stringify — no injection surface.
function locatorToJs(selector: string): string {
  if (selector.startsWith("text=")) {
    const t = JSON.stringify(selector.slice(5));
    return `[...document.querySelectorAll('*')].find(el => el.textContent.trim() === ${t})`;
  }
  if (selector.startsWith("label=")) {
    const t = JSON.stringify(selector.slice(6));
    return `[...document.querySelectorAll('label')].find(l => l.textContent.trim() === ${t})?.control`;
  }
  if (selector.startsWith("placeholder=")) {
    const t = JSON.stringify(selector.slice(12));
    return `document.querySelector('[placeholder=' + ${t} + ']')`;
  }
  // CSS selector — JSON.stringify escapes any special characters
  return `document.querySelector(${JSON.stringify(selector)})`;
}

type EvalResult = { result: { value: unknown } };

async function eval_<T>(cdp: CdpClient, expression: string): Promise<T> {
  const r = await cdp.send<EvalResult>("Runtime.evaluate", { expression, returnByValue: true });
  return r.result.value as T;
}

async function waitForLoad(cdp: CdpClient, timeoutMs = 5000): Promise<void> {
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    cdp.once("Page.loadEventFired", () => { clearTimeout(t); resolve(); });
  });
}

// ─── Public API (same interface as session.ts) ────────────────────────────────

export async function openSession(url: string): Promise<string> {
  const parsed = validateUrl(url);

  if (state.proc) await closeSession();

  state.endpoints.clear();
  state.capturing = false;
  state.targetOrigin = parsed.origin;

  const chrome = findChrome();
  const userDataDir = join(tmpdir(), `extrapi-${Date.now()}`);
  // Random port in private range — bound to 127.0.0.1 only (see flag below)
  const port = 19222 + Math.floor(Math.random() * 1000);
  state.port = port;

  state.proc = spawn(chrome, [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",  // never bind to 0.0.0.0
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--disable-default-apps",
    "--mute-audio",
    "--window-size=1440,900",
    url,
  ], {
    stdio: "ignore",
    detached: false,  // child process dies with the parent
  });

  state.proc.on("error", (err) => { console.error("Chrome error:", err.message); });

  await waitForCdp(port);
  state.cdp = await connectToPage(port);
  await state.cdp.send("Network.enable");
  await state.cdp.send("Page.enable");

  return parsed.origin;
}

export async function startCapture(): Promise<void> {
  if (!state.cdp) throw new Error("No active session. Call open_session first.");
  if (state.capturing) return;

  state.capturing = true;
  state.endpoints.clear();

  // requestId -> partial request data while we await the response
  type PendingReq = { method: string; url: string; pathname: string; headers: Record<string, string>; body: string | null };
  const pending = new Map<string, PendingReq>();

  state.cdp.on("Network.requestWillBeSent", (params) => {
    const p = params as { requestId: string; request: { url: string; method: string; headers: Record<string, string>; postData?: string }; type: string };

    let url: URL;
    try { url = new URL(p.request.url); } catch { return; }
    if (!shouldCapture(url)) return;
    if (!["Fetch", "XHR", "Other"].includes(p.type)) return;

    pending.set(p.requestId, {
      method:   p.request.method,
      url:      p.request.url,
      pathname: url.pathname,
      headers:  p.request.headers,
      body:     p.request.postData ?? null,
    });
  });

  state.cdp.on("Network.responseReceived", async (params) => {
    const p = params as { requestId: string; response: { status: number; mimeType: string } };
    const req = pending.get(p.requestId);
    if (!req) return;
    pending.delete(p.requestId);

    let body: string | null = null;
    const ct = p.response.mimeType ?? "";
    if (ct.includes("json") || ct.includes("text")) {
      try {
        const r = await state.cdp!.send<{ body: string; base64Encoded: boolean }>(
          "Network.getResponseBody", { requestId: p.requestId }
        );
        body = r.base64Encoded
          ? Buffer.from(r.body, "base64").toString("utf-8")
          : r.body;
      } catch { /* body unavailable — streaming or early close */ }
    }

    const key = endpointKey(req.method, req.pathname);
    const existing = state.endpoints.get(key);
    if (existing) { existing.count++; return; }

    const u = new URL(req.url);
    const queryParams: Record<string, string> = {};
    u.searchParams.forEach((v, k) => { queryParams[k] = v; });

    state.endpoints.set(key, {
      method:          req.method,
      url:             req.url,
      pathname:        req.pathname,
      queryParams,
      requestHeaders:  req.headers,
      requestBody:     parseBody(req.body ? req.body.slice(0, 4096) : null),
      responseStatus:  p.response.status,
      responseBody:    parseBody(body ? body.slice(0, 4096) : null),
      count:           1,
    });
  });
}

export async function stopCapture(): Promise<number> {
  state.capturing = false;
  return state.endpoints.size;
}

export async function navigate(url: string): Promise<string> {
  if (!state.cdp) throw new Error("No active session.");
  validateUrl(url);
  const load = waitForLoad(state.cdp, 5000);
  state.cdp.send("Page.navigate", { url }).catch(() => {});
  await load;
  return eval_<string>(state.cdp, "location.href");
}

export async function click(selector: string): Promise<string> {
  if (!state.cdp) throw new Error("No active session.");
  const js = `(${locatorToJs(selector)})?.click()`;
  await state.cdp.send("Runtime.evaluate", { expression: js });
  await new Promise(r => setTimeout(r, 500));
  return eval_<string>(state.cdp, "location.href");
}

export async function fill(selector: string, value: string): Promise<void> {
  if (!state.cdp) throw new Error("No active session.");
  // JSON.stringify ensures both selector and value are safely escaped
  const js = `
    const el = ${locatorToJs(selector)};
    if (el) {
      el.focus();
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  `;
  await state.cdp.send("Runtime.evaluate", { expression: js });
}

export async function pressKey(key: string): Promise<void> {
  if (!state.cdp) throw new Error("No active session.");
  await state.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key });
  await state.cdp.send("Input.dispatchKeyEvent", { type: "keyUp",   key });
  await new Promise(r => setTimeout(r, 500));
}

export async function getSnapshot(): Promise<string> {
  if (!state.cdp) throw new Error("No active session.");
  const url  = await eval_<string>(state.cdp, "location.href");
  const text = await eval_<string>(state.cdp, "document.body?.innerText ?? ''");
  const trimmed = text.length > 3000 ? text.slice(0, 3000) + `\n...(${text.length - 3000} chars truncated)` : text;
  return `[${url}]\n${trimmed}`;
}

export async function extractSession(): Promise<{
  cookies: Record<string, string>;
  bearerToken: string | null;
  localStorage: Record<string, string>;
  origin: string | null;
}> {
  if (!state.cdp) throw new Error("No active session.");

  const { cookies } = await state.cdp.send<{ cookies: Array<{ name: string; value: string }> }>(
    "Network.getAllCookies"
  );
  state.sessionCookies = cookies;

  const lsJson = await eval_<string>(
    state.cdp,
    "JSON.stringify(Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)])))"
  );
  const ls: Record<string, string> = JSON.parse(lsJson ?? "{}");
  state.sessionStorage = ls;

  let bearerToken: string | null = null;
  for (const ep of state.endpoints.values()) {
    const auth = ep.requestHeaders["authorization"] ?? ep.requestHeaders["Authorization"];
    if (auth?.startsWith("Bearer ")) { bearerToken = auth.slice(7); break; }
  }

  const cookieMap: Record<string, string> = {};
  for (const c of cookies) cookieMap[c.name] = c.value;

  return { cookies: cookieMap, bearerToken, localStorage: ls, origin: state.targetOrigin };
}

export async function closeSession(): Promise<void> {
  if (state.cdp) { state.cdp.close(); state.cdp = null; }
  if (state.proc) { state.proc.kill("SIGTERM"); state.proc = null; }
  state.port = null;
}
