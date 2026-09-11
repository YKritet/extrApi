import { chromium } from "playwright";
import type { SessionState, CapturedRequest, CapturedResponse, ApiEndpoint } from "./types.js";

const SKIP_EXTENSIONS = new Set([
  ".js", ".css", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico",
  ".woff", ".woff2", ".ttf", ".eot", ".mp4", ".webp", ".avif",
]);

const SKIP_HOSTS = ["google-analytics.com", "googletagmanager.com", "hotjar.com", "segment.com"];

export const state: SessionState = {
  browser: null,
  context: null,
  page: null,
  endpoints: new Map(),
  capturing: false,
  sessionCookies: [],
  sessionStorage: {},
  targetOrigin: null,
};

function endpointKey(method: string, pathname: string): string {
  // Normalize path params: /users/123/posts/456 -> /users/{id}/posts/{id}
  const normalized = pathname
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "/{uuid}")
    .replace(/\/\d+/g, "/{id}");
  return `${method.toUpperCase()} ${normalized}`;
}

function shouldCapture(url: URL): boolean {
  if (SKIP_HOSTS.some((h) => url.hostname.includes(h))) return false;
  const ext = url.pathname.slice(url.pathname.lastIndexOf(".")).toLowerCase();
  if (SKIP_EXTENSIONS.has(ext)) return false;
  return true;
}

function parseBody(body: string | null): unknown | null {
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

export async function openSession(url: string): Promise<string> {
  if (state.browser) {
    await state.browser.close();
  }

  state.endpoints.clear();
  state.capturing = false;

  const parsed = new URL(url);
  state.targetOrigin = parsed.origin;

  state.browser = await chromium.launch({ headless: false });
  state.context = await state.browser.newContext({
    recordVideo: undefined,
    viewport: { width: 1440, height: 900 },
  });
  state.page = await state.context.newPage();

  await state.page.goto(url);

  return parsed.origin;
}

export async function startCapture(): Promise<void> {
  if (!state.page || !state.context) throw new Error("No active session. Call open_session first.");
  if (state.capturing) return;

  state.capturing = true;
  state.endpoints.clear();

  // Intercept all requests
  state.page.on("request", async (req) => {
    const url = new URL(req.url());
    if (!shouldCapture(url)) return;
    if (state.targetOrigin && !req.url().startsWith(state.targetOrigin)) {
      // Still capture cross-origin API calls but flag them
    }

    const resource = req.resourceType();
    if (!["fetch", "xhr", "other"].includes(resource)) return;

    const captured: CapturedRequest = {
      method: req.method(),
      url: req.url(),
      pathname: url.pathname,
      headers: req.headers(),
      body: req.postData() ?? null,
      timestamp: Date.now(),
    };

    // Attach to response handler via request storage
    (req as unknown as Record<string, unknown>)["_captured"] = captured;
  });

  state.page.on("response", async (res) => {
    const req = res.request();
    const captured = (req as unknown as Record<string, unknown>)["_captured"] as CapturedRequest | undefined;
    if (!captured) return;

    let body: string | null = null;
    const ct = res.headers()["content-type"] ?? "";
    if (ct.includes("json") || ct.includes("text")) {
      try {
        body = await res.text();
      } catch {
        body = null;
      }
    }

    const response: CapturedResponse = {
      status: res.status(),
      headers: res.headers(),
      body,
    };

    const key = endpointKey(captured.method, captured.pathname);
    const existing = state.endpoints.get(key);

    if (existing) {
      existing.count++;
    } else {
      const url = new URL(captured.url);
      const queryParams: Record<string, string> = {};
      url.searchParams.forEach((v, k) => { queryParams[k] = v; });

      const rawReqBody = captured.body ? captured.body.slice(0, 4096) : null;
      const rawResBody = response.body ? response.body.slice(0, 4096) : null;

      state.endpoints.set(key, {
        method: captured.method,
        url: captured.url,
        pathname: captured.pathname,
        queryParams,
        requestHeaders: captured.headers,
        requestBody: parseBody(rawReqBody),
        responseStatus: response.status,
        responseBody: parseBody(rawResBody),
        count: 1,
      });
    }
  });
}

export async function navigate(url: string): Promise<string> {
  if (!state.page) throw new Error("No active session.");
  await state.page.goto(url, { waitUntil: "domcontentloaded" });
  await state.page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
  return state.page.url();
}

export async function click(selector: string): Promise<string> {
  if (!state.page) throw new Error("No active session.");
  await state.page.locator(selector).first().click();
  await state.page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
  return state.page.url();
}

export async function fill(selector: string, value: string): Promise<void> {
  if (!state.page) throw new Error("No active session.");
  await state.page.locator(selector).first().fill(value);
}

export async function pressKey(key: string): Promise<void> {
  if (!state.page) throw new Error("No active session.");
  await state.page.keyboard.press(key);
  await state.page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
}

export async function getSnapshot(): Promise<string> {
  if (!state.page) throw new Error("No active session.");
  const url = state.page.url();
  const aria = await state.page.ariaSnapshot();
  const trimmed = aria.length > 3000 ? aria.slice(0, 3000) + `\n...(${aria.length - 3000} chars truncated)` : aria;
  return `[${url}]\n${trimmed}`;
}

export async function stopCapture(): Promise<number> {
  state.capturing = false;
  return state.endpoints.size;
}

export async function extractSession(): Promise<{
  cookies: Record<string, string>;
  bearerToken: string | null;
  localStorage: Record<string, string>;
  origin: string | null;
}> {
  if (!state.context || !state.page) throw new Error("No active session.");

  const cookies = await state.context.cookies();
  state.sessionCookies = cookies;

  const ls = await state.page.evaluate(() => {
    const result: Record<string, string> = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      result[key] = localStorage.getItem(key) ?? "";
    }
    return result;
  });
  state.sessionStorage = ls;

  // Find Bearer token across endpoints
  let bearerToken: string | null = null;
  for (const ep of state.endpoints.values()) {
    const auth = ep.requestHeaders["authorization"] ?? ep.requestHeaders["Authorization"];
    if (auth?.startsWith("Bearer ")) {
      bearerToken = auth.slice(7);
      break;
    }
  }

  const cookieMap: Record<string, string> = {};
  for (const c of cookies) {
    cookieMap[c.name] = c.value;
  }

  return { cookies: cookieMap, bearerToken, localStorage: ls, origin: state.targetOrigin };
}

export async function closeSession(): Promise<void> {
  if (state.browser) {
    await state.browser.close();
    state.browser = null;
    state.context = null;
    state.page = null;
  }
}
