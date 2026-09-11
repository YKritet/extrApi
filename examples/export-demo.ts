// Offline demo of the extrApi export pipeline.
//
// It builds a small set of captured endpoints by hand — no browser, no
// network, no credentials, no external site — and runs them through the same
// export functions the MCP tools use, so you can see exactly what a captured
// session turns into: an OpenAPI 3.0 spec, curl snippets, and LLM-callable
// tool definitions.
//
// Run with: npm run demo

import type { ApiEndpoint } from "../src/types.js";
import {
  buildOpenApiSpec,
  buildCurlSnippets,
  buildToolDefinitions,
} from "../src/export.js";

const ORIGIN = "https://demo.example";

// A stand-in for what a real session would have captured. The placeholder
// Bearer value below is fabricated for display only — not a real credential.
const endpoints = new Map<string, ApiEndpoint>([
  [
    "GET /api/users",
    {
      method: "GET",
      url: `${ORIGIN}/api/users?page=1`,
      pathname: "/api/users",
      queryParams: { page: "1" },
      requestHeaders: { authorization: "Bearer DEMO_PLACEHOLDER_TOKEN" },
      requestBody: null,
      responseStatus: 200,
      responseBody: [{ id: 1, name: "Alice" }, { id: 2, name: "Bob" }],
      count: 3,
    },
  ],
  [
    "GET /api/posts/{id}",
    {
      method: "GET",
      url: `${ORIGIN}/api/posts/42`,
      pathname: "/api/posts/42",
      queryParams: {},
      requestHeaders: { authorization: "Bearer DEMO_PLACEHOLDER_TOKEN" },
      requestBody: null,
      responseStatus: 200,
      responseBody: { id: 42, title: "Hello World", userId: 1 },
      count: 1,
    },
  ],
  [
    "POST /api/login",
    {
      method: "POST",
      url: `${ORIGIN}/api/login`,
      pathname: "/api/login",
      queryParams: {},
      requestHeaders: { "content-type": "application/json" },
      requestBody: { email: "alice@example.com", password: "hunter2" },
      responseStatus: 200,
      responseBody: { token: "tok_demo", userId: 1 },
      count: 1,
    },
  ],
]);

function section(title: string): void {
  console.log(`\n${"─".repeat(72)}\n${title}\n${"─".repeat(72)}`);
}

section("OpenAPI 3.0 spec");
console.log(JSON.stringify(buildOpenApiSpec(endpoints, ORIGIN), null, 2));

section("curl snippets");
console.log(buildCurlSnippets(endpoints).join("\n\n"));

section("LLM tool definitions");
console.log(JSON.stringify(buildToolDefinitions(endpoints), null, 2));
