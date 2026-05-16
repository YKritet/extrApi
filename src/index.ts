#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { openSession, startCapture, stopCapture, extractSession, closeSession, state } from "./session.js";
import { buildOpenApiSpec, buildCurlSnippets } from "./export.js";

const server = new McpServer({
  name: "extrapi",
  version: "1.0.0",
});

// ─── Tool: open_session ───────────────────────────────────────────────────────
server.registerTool(
  "open_session",
  {
    description:
      "Open a browser window pointing at the given URL. If the app requires login, the browser stays open so you can log in manually. Call start_capture before or after logging in.",
    inputSchema: {
      url: z.string().url().describe("The URL of the web app to open"),
    },
  },
  async ({ url }) => {
    const origin = await openSession(url);
    return {
      content: [
        {
          type: "text",
          text: `Browser opened at ${url}\nOrigin: ${origin}\n\nIf the app requires login, please log in now in the browser window.\nWhen ready, call start_capture to begin recording API traffic.`,
        },
      ],
    };
  }
);

// ─── Tool: start_capture ─────────────────────────────────────────────────────
server.registerTool(
  "start_capture",
  {
    description:
      "Start intercepting all API (XHR/fetch) network requests in the open browser session. Use the app normally — browse, click, submit forms — and all API calls will be recorded.",
    inputSchema: {},
  },
  async () => {
    await startCapture();
    return {
      content: [
        {
          type: "text",
          text: "Capturing started. Use the app in the browser — navigate, click, submit forms.\nWhen done, call stop_capture to finish recording.",
        },
      ],
    };
  }
);

// ─── Tool: stop_capture ──────────────────────────────────────────────────────
server.registerTool(
  "stop_capture",
  {
    description: "Stop intercepting network requests and return a summary of captured endpoints.",
    inputSchema: {},
  },
  async () => {
    const count = await stopCapture();
    const summary = Array.from(state.endpoints.values())
      .map((ep) => `  ${ep.method.padEnd(6)} ${ep.pathname}  (${ep.count}x, status ${ep.responseStatus})`)
      .join("\n");

    return {
      content: [
        {
          type: "text",
          text: `Capture stopped. Found ${count} unique endpoint(s):\n\n${summary || "  (none)"}`,
        },
      ],
    };
  }
);

// ─── Tool: export_spec ───────────────────────────────────────────────────────
server.registerTool(
  "export_spec",
  {
    description:
      "Export all captured API endpoints as an OpenAPI 3.0 JSON spec and curl command snippets. Optionally override the session token used in curl examples.",
    inputSchema: {
      token: z
        .string()
        .optional()
        .describe("Bearer token to inject into curl snippets (uses captured token if omitted)"),
      output_path: z
        .string()
        .optional()
        .describe("File path to write the OpenAPI JSON spec (e.g. ./api-spec.json)"),
    },
  },
  async ({ token, output_path }) => {
    if (state.endpoints.size === 0) {
      return {
        content: [{ type: "text", text: "No endpoints captured yet. Run start_capture first." }],
      };
    }

    const spec = buildOpenApiSpec(state.endpoints, state.targetOrigin);
    const specJson = JSON.stringify(spec, null, 2);

    const curlToken = token ?? findBearerToken();
    const snippets = buildCurlSnippets(state.endpoints, curlToken ?? undefined);

    if (output_path) {
      const { writeFileSync } = await import("fs");
      writeFileSync(output_path, specJson, "utf-8");
    }

    const curlSample = snippets.slice(0, 5).join("\n\n");
    const more = snippets.length > 5 ? `\n\n... and ${snippets.length - 5} more endpoints` : "";

    return {
      content: [
        {
          type: "text",
          text:
            `## OpenAPI Spec (${state.endpoints.size} endpoints)\n\n` +
            (output_path ? `Spec written to: ${output_path}\n\n` : "") +
            "```json\n" +
            specJson +
            "\n```\n\n" +
            `## curl Snippets\n\n\`\`\`bash\n${curlSample}${more}\n\`\`\``,
        },
      ],
    };
  }
);

// ─── Tool: get_session_token ─────────────────────────────────────────────────
server.registerTool(
  "get_session_token",
  {
    description:
      "Extract the session credentials from the current browser session: cookies, localStorage values, and any Bearer token found in captured requests. Use this to replay API calls without reopening the browser.",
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
    description:
      "Replay a previously captured API request with an optional new Bearer token. Useful for verifying that an endpoint works headlessly after extracting your session token.",
    inputSchema: {
      method: z.string().describe("HTTP method (GET, POST, etc.)"),
      url: z.string().url().describe("Full URL to request"),
      token: z.string().optional().describe("Bearer token for Authorization header"),
      body: z.string().optional().describe("JSON body string for POST/PUT/PATCH"),
    },
  },
  async ({ method, url, token, body }) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const res = await fetch(url, {
      method,
      headers,
      body: body ?? undefined,
    });

    const text = await res.text();
    let pretty: string;
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      pretty = text;
    }

    return {
      content: [
        {
          type: "text",
          text: `## ${method} ${url}\nStatus: ${res.status}\n\n\`\`\`json\n${pretty}\n\`\`\``,
        },
      ],
    };
  }
);

// ─── Tool: close_session ─────────────────────────────────────────────────────
server.registerTool(
  "close_session",
  {
    description: "Close the browser window and end the Playwright session.",
    inputSchema: {},
  },
  async () => {
    await closeSession();
    return {
      content: [{ type: "text", text: "Browser session closed." }],
    };
  }
);

// ─── Helpers ──────────────────────────────────────────────────────────────────
function findBearerToken(): string | null {
  for (const ep of state.endpoints.values()) {
    const auth = ep.requestHeaders["authorization"] ?? ep.requestHeaders["Authorization"];
    if (auth?.startsWith("Bearer ")) return auth.slice(7);
  }
  return null;
}

// ─── Start ────────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
