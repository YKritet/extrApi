import type { ApiEndpoint } from "./types.js";

interface OpenApiSpec {
  openapi: string;
  info: { title: string; version: string };
  servers: Array<{ url: string }>;
  paths: Record<string, Record<string, unknown>>;
}

export function inferSchema(value: unknown): Record<string, unknown> {
  if (value === null) return { type: "null" };
  if (typeof value === "string") return { type: "string" };
  if (typeof value === "number") return { type: "number" };
  if (typeof value === "boolean") return { type: "boolean" };
  if (Array.isArray(value)) {
    return { type: "array", items: value.length > 0 ? inferSchema(value[0]) : {} };
  }
  if (typeof value === "object") {
    const properties: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      properties[k] = inferSchema(v);
    }
    return { type: "object", properties };
  }
  return {};
}

function buildSecurityHeaders(headers: Record<string, string>): {
  security: unknown[];
  securitySchemes: Record<string, unknown>;
} {
  const security: unknown[] = [];
  const securitySchemes: Record<string, unknown> = {};

  const auth = headers["authorization"] ?? headers["Authorization"];
  if (auth?.startsWith("Bearer ")) {
    securitySchemes["bearerAuth"] = { type: "http", scheme: "bearer" };
    security.push({ bearerAuth: [] });
  }

  const apiKey = headers["x-api-key"] ?? headers["X-Api-Key"];
  if (apiKey) {
    securitySchemes["apiKeyAuth"] = { type: "apiKey", in: "header", name: "X-Api-Key" };
    security.push({ apiKeyAuth: [] });
  }

  return { security, securitySchemes };
}

export function buildOpenApiSpec(
  endpoints: Map<string, ApiEndpoint>,
  origin: string | null
): OpenApiSpec {
  const paths: Record<string, Record<string, unknown>> = {};
  const allSecuritySchemes: Record<string, unknown> = {};

  for (const ep of endpoints.values()) {
    // Normalize path for OpenAPI (replace numeric segments with {id})
    const openApiPath = ep.pathname
      .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "/{uuid}")
      .replace(/\/\d+/g, "/{id}");

    if (!paths[openApiPath]) paths[openApiPath] = {};

    const method = ep.method.toLowerCase();
    const { security, securitySchemes } = buildSecurityHeaders(ep.requestHeaders);
    Object.assign(allSecuritySchemes, securitySchemes);

    const parameters: unknown[] = [];

    // Query params
    for (const [name, example] of Object.entries(ep.queryParams)) {
      parameters.push({
        name,
        in: "query",
        schema: { type: "string", example },
      });
    }

    // Path params
    const pathParams = openApiPath.match(/\{[^}]+\}/g) ?? [];
    for (const param of pathParams) {
      const name = param.slice(1, -1);
      parameters.push({ name, in: "path", required: true, schema: { type: "string" } });
    }

    const operation: Record<string, unknown> = {
      summary: `${ep.method} ${openApiPath}`,
      parameters,
      security,
      responses: {
        [String(ep.responseStatus)]: {
          description: "Response",
          content:
            ep.responseBody !== null
              ? { "application/json": { schema: inferSchema(ep.responseBody) } }
              : undefined,
        },
      },
    };

    if (ep.requestBody !== null && ["post", "put", "patch"].includes(method)) {
      operation["requestBody"] = {
        content: {
          "application/json": { schema: inferSchema(ep.requestBody) },
        },
      };
    }

    if (ep.count > 1) {
      operation["description"] = `Observed ${ep.count} times during session`;
    }

    paths[openApiPath][method] = operation;
  }

  return {
    openapi: "3.0.3",
    info: { title: `${origin ?? "App"} API`, version: "0.0.1" },
    servers: origin ? [{ url: origin }] : [],
    paths,
    ...(Object.keys(allSecuritySchemes).length > 0
      ? { components: { securitySchemes: allSecuritySchemes } }
      : {}),
  } as OpenApiSpec;
}

// ─── LLM tool definitions ──────────────────────────────────────────────────────

// A single observed operation expressed as an LLM function-calling tool.
// Shape is compatible with Anthropic/OpenAI tool schemas: name + description +
// a JSON-Schema `input_schema`. `method` and `pathTemplate` let a caller
// reconstruct the request (see replay_request).
export interface LlmTool {
  name: string;
  description: string;
  method: string;
  pathTemplate: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
  };
}

// Derive a stable, snake_case tool name from an HTTP verb and a normalized path.
// GET /api/users            -> get_api_users
// GET /api/posts/{id}       -> get_api_posts_by_id
// POST /api/login           -> post_api_login
// GET /                     -> get_root
export function toToolName(method: string, pathTemplate: string): string {
  const segments = pathTemplate.split("/").filter(Boolean);
  const parts = segments.map((seg) => {
    const param = seg.match(/^\{(.+)\}$/);
    if (param) return `by_${param[1]}`;
    return seg.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  });
  const slug = parts.join("_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  return `${method.toLowerCase()}_${slug || "root"}`;
}

// Convert captured endpoints into LLM-callable tool definitions. Path params
// become required string inputs, query params optional strings, and a JSON
// request body (for POST/PUT/PATCH) becomes a required `body` object whose
// schema is inferred from the captured payload.
export function buildToolDefinitions(endpoints: Map<string, ApiEndpoint>): LlmTool[] {
  const tools: LlmTool[] = [];
  const used = new Set<string>();

  for (const ep of endpoints.values()) {
    const pathTemplate = ep.pathname
      .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "/{uuid}")
      .replace(/\/\d+/g, "/{id}");

    let name = toToolName(ep.method, pathTemplate);
    // Disambiguate collisions (e.g. /{id} and /{uuid} both after normalization).
    if (used.has(name)) {
      let i = 2;
      while (used.has(`${name}_${i}`)) i++;
      name = `${name}_${i}`;
    }
    used.add(name);

    const properties: Record<string, unknown> = {};
    const required: string[] = [];

    const pathParams = pathTemplate.match(/\{[^}]+\}/g) ?? [];
    for (const p of pathParams) {
      const paramName = p.slice(1, -1);
      properties[paramName] = { type: "string", description: `Path parameter ${p}` };
      required.push(paramName);
    }

    for (const [key, example] of Object.entries(ep.queryParams)) {
      properties[key] = { type: "string", description: `Query parameter`, example };
    }

    const method = ep.method.toLowerCase();
    if (ep.requestBody !== null && ["post", "put", "patch"].includes(method)) {
      properties["body"] = inferSchema(ep.requestBody);
      required.push("body");
    }

    const seen = ep.count > 1 ? ` (observed ${ep.count}x)` : "";
    tools.push({
      name,
      description: `${ep.method} ${pathTemplate} -> ${ep.responseStatus}${seen}`,
      method: ep.method,
      pathTemplate,
      input_schema: { type: "object", properties, required },
    });
  }

  return tools;
}

export function buildCurlSnippets(
  endpoints: Map<string, ApiEndpoint>,
  token?: string
): string[] {
  const snippets: string[] = [];

  for (const ep of endpoints.values()) {
    const parts: string[] = [`curl -X ${ep.method}`];

    // Auth header
    if (token) {
      parts.push(`  -H "Authorization: Bearer ${token}"`);
    } else {
      const auth = ep.requestHeaders["authorization"] ?? ep.requestHeaders["Authorization"];
      if (auth) parts.push(`  -H "Authorization: ${auth}"`);
    }

    // Content-Type for body requests
    if (ep.requestBody && ["POST", "PUT", "PATCH"].includes(ep.method)) {
      parts.push(`  -H "Content-Type: application/json"`);
      parts.push(`  -d '${JSON.stringify(ep.requestBody)}'`);
    }

    parts.push(`  "${ep.url}"`);

    snippets.push(`# ${ep.method} ${ep.pathname} (seen ${ep.count}x)\n` + parts.join(" \\\n"));
  }

  return snippets;
}
