#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { openSession, navigate, click, fill, pressKey, getSnapshot, startCapture, stopCapture, extractSession, closeSession, state } from "./session-cdp.js";
import { buildOpenApiSpec, buildToolDefinitions } from "./export.js";

const server = new McpServer({
  name: "extrapi",
  version: "1.0.0",
});

// ─── Tool: open_session ───────────────────────────────────────────────────────
server.registerTool(
  "open_session",
  {
    description: "Open browser at URL. Log in if needed, then call start_capture.",
    inputSchema: {
      url: z.string().url().describe("Web app URL"),
    },
  },
  async ({ url }) => {
    const origin = await openSession(url);
    return {
      content: [{ type: "text", text: `Browser opened. Origin: ${origin}` }],
    };
  }
);

// ─── Tool: snapshot ───────────────────────────────────────────────────────────
server.registerTool(
  "snapshot",
  {
    description: "Get the current page URL and ARIA accessibility tree. Use this to understand page structure before clicking or filling.",
    inputSchema: {},
  },
  async () => {
    const snap = await getSnapshot();
    return { content: [{ type: "text", text: snap }] };
  }
);

// ─── Tool: navigate ───────────────────────────────────────────────────────────
server.registerTool(
  "navigate",
  {
    description: "Navigate the browser to a URL (absolute or relative to origin). Returns the final URL after navigation.",
    inputSchema: {
      url: z.string().describe("URL to navigate to"),
    },
  },
  async ({ url }) => {
    const finalUrl = await navigate(url);
    return { content: [{ type: "text", text: `Navigated to ${finalUrl}` }] };
  }
);

// ─── Tool: click ──────────────────────────────────────────────────────────────
server.registerTool(
  "click",
  {
    description: "Click an element. Selector supports CSS, text (text=Sign In), role (role=button[name='Submit']), label (label=Email), placeholder (placeholder=Search).",
    inputSchema: {
      selector: z.string().describe("Playwright locator string"),
    },
  },
  async ({ selector }) => {
    const url = await click(selector);
    return { content: [{ type: "text", text: `Clicked. Current URL: ${url}` }] };
  }
);

// ─── Tool: fill ───────────────────────────────────────────────────────────────
server.registerTool(
  "fill",
  {
    description: "Type a value into an input field. Selector supports CSS, label (label=Email), placeholder (placeholder=Search).",
    inputSchema: {
      selector: z.string().describe("Playwright locator string"),
      value: z.string().describe("Value to type"),
    },
  },
  async ({ selector, value }) => {
    await fill(selector, value);
    return { content: [{ type: "text", text: `Filled "${selector}" with value.` }] };
  }
);

// ─── Tool: press ──────────────────────────────────────────────────────────────
server.registerTool(
  "press",
  {
    description: "Press a keyboard key (e.g. Enter, Tab, Escape, ArrowDown).",
    inputSchema: {
      key: z.string().describe("Key name (Enter, Tab, Escape, etc.)"),
    },
  },
  async ({ key }) => {
    await pressKey(key);
    return { content: [{ type: "text", text: `Pressed ${key}.` }] };
  }
);

// ─── Tool: start_capture ─────────────────────────────────────────────────────
server.registerTool(
  "start_capture",
  {
    description: "Begin recording XHR/fetch API calls. Use the app normally, then call stop_capture.",
    inputSchema: {},
  },
  async () => {
    await startCapture();
    return {
      content: [{ type: "text", text: "Capturing started." }],
    };
  }
);

// ─── Tool: stop_capture ──────────────────────────────────────────────────────
server.registerTool(
  "stop_capture",
  {
    description: "Stop recording. Returns captured endpoint summary.",
    inputSchema: {},
  },
  async () => {
    const count = await stopCapture();
    const eps = Array.from(state.endpoints.values());
    const shown = eps.slice(0, 20);
    const summary = shown
      .map((ep) => `${ep.method} ${ep.pathname} ${ep.responseStatus} (${ep.count}x)`)
      .join("\n");
    const overflow = count > 20 ? `\n...and ${count - 20} more` : "";

    return {
      content: [{ type: "text", text: `${count} endpoint(s):\n${summary || "(none)"}${overflow}` }],
    };
  }
);

// ─── Tool: list_operations ───────────────────────────────────────────────────
server.registerTool(
  "list_operations",
  {
    description: "Return captured endpoints as LLM-callable tool definitions (name, description, JSON-Schema inputs). Use these to know which observed operations can be invoked via replay_request.",
    inputSchema: {},
  },
  async () => {
    if (state.endpoints.size === 0) {
      return { content: [{ type: "text", text: "No endpoints captured yet." }] };
    }
    const tools = buildToolDefinitions(state.endpoints);
    return {
      content: [{ type: "text", text: JSON.stringify(tools, null, 2) }],
    };
  }
);

// ─── Tool: export_spec ───────────────────────────────────────────────────────
server.registerTool(
  "export_spec",
  {
    description: "Write captured endpoints as OpenAPI 3.0 JSON to a file.",
    inputSchema: {
      output_path: z.string().describe("File path for the OpenAPI JSON (e.g. ./api-spec.json)"),
    },
  },
  async ({ output_path }) => {
    if (state.endpoints.size === 0) {
      return { content: [{ type: "text", text: "No endpoints captured yet." }] };
    }

    const spec = buildOpenApiSpec(state.endpoints, state.targetOrigin);
    const { writeFileSync } = await import("fs");
    writeFileSync(output_path, JSON.stringify(spec), "utf-8");

    const eps = Array.from(state.endpoints.values());
    const summary = eps
      .slice(0, 20)
      .map((ep) => `${ep.method} ${ep.pathname} ${ep.responseStatus}`)
      .join("\n");
    const overflow = eps.length > 20 ? `\n...and ${eps.length - 20} more` : "";

    return {
      content: [{ type: "text", text: `Spec written to ${output_path} (${eps.length} endpoints):\n${summary}${overflow}` }],
    };
  }
);

// ─── Tool: get_session_token ─────────────────────────────────────────────────
server.registerTool(
  "get_session_token",
  {
    description: "Extract Bearer token, cookies, and auth localStorage from the current session.",
    inputSchema: {},
  },
  async () => {
    const session = await extractSession();

    const lines: string[] = [];

    if (session.bearerToken) {
      lines.push(`## Bearer Token\n\`\`\`\n${session.bearerToken}\n\`\`\``);
    }

    const importantCookies = Object.entries(session.cookies)
      .filter(([k]) => !k.startsWith("_ga") && !k.startsWith("_gid"))
      .slice(0, 10);

    if (importantCookies.length > 0) {
      const cookieStr = importantCookies.map(([k, v]) => `${k}=${v}`).join("; ");
      lines.push(`## Cookies\n\`\`\`\nCookie: ${cookieStr}\n\`\`\``);
    }

    const lsKeys = Object.entries(session.localStorage)
      .filter(([k]) => k.toLowerCase().includes("token") || k.toLowerCase().includes("auth") || k.toLowerCase().includes("session"))
      .slice(0, 5);

    if (lsKeys.length > 0) {
      lines.push(
        "## LocalStorage (auth-related)\n```\n" +
          lsKeys.map(([k, v]) => `${k}: ${v}`).join("\n") +
          "\n```"
      );
    }

    if (lines.length === 0) {
      lines.push("No auth credentials found. Make sure you are logged in and have called start_capture.");
    }

    return {
      content: [{ type: "text", text: lines.join("\n\n") }],
    };
  }
);

// ─── Tool: replay_request ────────────────────────────────────────────────────
server.registerTool(
  "replay_request",
  {
    description: "Replay a captured API request. Returns status and truncated response body.",
    inputSchema: {
      method: z.string().describe("HTTP method (GET, POST, etc.)"),
      url: z.string().url().describe("Full URL"),
      token: z.string().optional().describe("Bearer token"),
      body: z.string().optional().describe("JSON body for POST/PUT/PATCH"),
    },
  },
  async ({ method, url, token, body }) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const res = await fetch(url, { method, headers, body: body ?? undefined });

    const raw = await res.text();
    const truncated = raw.length > 2000 ? raw.slice(0, 2000) + `\n...(${raw.length - 2000} chars truncated)` : raw;

    return {
      content: [{ type: "text", text: `${method} ${url}\nStatus: ${res.status}\n\n${truncated}` }],
    };
  }
);

// ─── Tool: close_session ─────────────────────────────────────────────────────
server.registerTool(
  "close_session",
  {
    description: "Close the browser session.",
    inputSchema: {},
  },
  async () => {
    await closeSession();
    return {
      content: [{ type: "text", text: "Browser session closed." }],
    };
  }
);

// ─── Start ────────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
