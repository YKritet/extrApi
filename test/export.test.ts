import { describe, it, expect } from "vitest";
import { inferSchema, buildOpenApiSpec, buildCurlSnippets, buildToolDefinitions, toToolName } from "../src/export.js";
import type { ApiEndpoint } from "../src/types.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMap(endpoints: Partial<ApiEndpoint>[]): Map<string, ApiEndpoint> {
  const base: ApiEndpoint = {
    method: "GET",
    url: "http://example.com/api/users",
    pathname: "/api/users",
    queryParams: {},
    requestHeaders: {},
    requestBody: null,
    responseStatus: 200,
    responseBody: [{ id: 1, name: "Alice" }],
    count: 1,
  };
  const map = new Map<string, ApiEndpoint>();
  for (const partial of endpoints) {
    const ep = { ...base, ...partial };
    map.set(`${ep.method} ${ep.pathname}`, ep);
  }
  return map;
}

// ─── inferSchema ─────────────────────────────────────────────────────────────

describe("inferSchema", () => {
  it("handles null", () => {
    expect(inferSchema(null)).toEqual({ type: "null" });
  });

  it("handles primitives", () => {
    expect(inferSchema("hello")).toEqual({ type: "string" });
    expect(inferSchema(42)).toEqual({ type: "number" });
    expect(inferSchema(true)).toEqual({ type: "boolean" });
  });

  it("handles empty array", () => {
    expect(inferSchema([])).toEqual({ type: "array", items: {} });
  });

  it("infers array item type from first element", () => {
    expect(inferSchema([1, 2, 3])).toEqual({ type: "array", items: { type: "number" } });
    expect(inferSchema([{ id: 1 }])).toEqual({
      type: "array",
      items: { type: "object", properties: { id: { type: "number" } } },
    });
  });

  it("handles flat objects", () => {
    expect(inferSchema({ id: 1, name: "Alice", active: true })).toEqual({
      type: "object",
      properties: {
        id: { type: "number" },
        name: { type: "string" },
        active: { type: "boolean" },
      },
    });
  });

  it("handles nested objects recursively", () => {
    expect(inferSchema({ user: { id: 1 } })).toEqual({
      type: "object",
      properties: {
        user: {
          type: "object",
          properties: { id: { type: "number" } },
        },
      },
    });
  });
});

// ─── buildOpenApiSpec ────────────────────────────────────────────────────────

describe("buildOpenApiSpec", () => {
  it("produces a valid OpenAPI 3.0.3 envelope", () => {
    const spec = buildOpenApiSpec(makeMap([{}]), "http://example.com");
    expect(spec.openapi).toBe("3.0.3");
    expect(spec.info.title).toBe("http://example.com API");
    expect(spec.servers).toEqual([{ url: "http://example.com" }]);
  });

  it("uses 'App API' and empty servers when origin is null", () => {
    const spec = buildOpenApiSpec(makeMap([{}]), null);
    expect(spec.info.title).toBe("App API");
    expect(spec.servers).toEqual([]);
  });

  it("adds GET /api/users path", () => {
    const spec = buildOpenApiSpec(makeMap([{}]), "http://example.com");
    expect(spec.paths["/api/users"]).toBeDefined();
    expect(spec.paths["/api/users"]["get"]).toBeDefined();
  });

  it("normalizes numeric segments to {id}", () => {
    const spec = buildOpenApiSpec(
      makeMap([{ url: "http://example.com/api/posts/123", pathname: "/api/posts/123" }]),
      "http://example.com"
    );
    expect(spec.paths["/api/posts/{id}"]).toBeDefined();
  });

  it("normalizes UUIDs to {uuid}", () => {
    const spec = buildOpenApiSpec(
      makeMap([{
        url: "http://example.com/api/items/550e8400-e29b-41d4-a716-446655440000",
        pathname: "/api/items/550e8400-e29b-41d4-a716-446655440000",
      }]),
      "http://example.com"
    );
    expect(spec.paths["/api/items/{uuid}"]).toBeDefined();
  });

  it("adds query params as parameters", () => {
    const spec = buildOpenApiSpec(
      makeMap([{ queryParams: { page: "1", limit: "10" } }]),
      "http://example.com"
    );
    const params = spec.paths["/api/users"]["get"].parameters as Array<{ name: string }>;
    expect(params.map((p) => p.name)).toContain("page");
    expect(params.map((p) => p.name)).toContain("limit");
  });

  it("adds path params for {id} segments", () => {
    const spec = buildOpenApiSpec(
      makeMap([{ url: "http://example.com/api/posts/123", pathname: "/api/posts/123" }]),
      "http://example.com"
    );
    const params = spec.paths["/api/posts/{id}"]["get"].parameters as Array<{ name: string; in: string }>;
    const idParam = params.find((p) => p.name === "id");
    expect(idParam?.in).toBe("path");
  });

  it("adds requestBody for POST with JSON body", () => {
    const spec = buildOpenApiSpec(
      makeMap([{
        method: "POST",
        pathname: "/api/login",
        url: "http://example.com/api/login",
        requestBody: { email: "a@b.com", password: "pw" },
        responseBody: { token: "tok" },
      }]),
      "http://example.com"
    ) as Record<string, unknown>;
    const op = (spec.paths as Record<string, Record<string, unknown>>)["/api/login"]["post"] as Record<string, unknown>;
    expect(op.requestBody).toBeDefined();
  });

  it("does NOT add requestBody for GET", () => {
    const spec = buildOpenApiSpec(makeMap([{ requestBody: { spurious: true } }]), "http://example.com");
    expect((spec.paths["/api/users"]["get"] as Record<string, unknown>).requestBody).toBeUndefined();
  });

  it("adds bearerAuth security scheme when Authorization: Bearer present", () => {
    const spec = buildOpenApiSpec(
      makeMap([{ requestHeaders: { authorization: "Bearer tok_abc" } }]),
      "http://example.com"
    ) as Record<string, unknown>;
    const schemes = (spec.components as Record<string, unknown>)?.securitySchemes as Record<string, unknown>;
    expect(schemes?.bearerAuth).toBeDefined();
  });

  it("adds apiKeyAuth scheme when x-api-key header present", () => {
    const spec = buildOpenApiSpec(
      makeMap([{ requestHeaders: { "x-api-key": "key123" } }]),
      "http://example.com"
    ) as Record<string, unknown>;
    const schemes = (spec.components as Record<string, unknown>)?.securitySchemes as Record<string, unknown>;
    expect(schemes?.apiKeyAuth).toBeDefined();
  });

  it("infers response body schema", () => {
    const spec = buildOpenApiSpec(
      makeMap([{ responseBody: [{ id: 1, name: "Alice" }], responseStatus: 200 }]),
      "http://example.com"
    );
    const response = spec.paths["/api/users"]["get"].responses["200"] as Record<string, unknown>;
    const content = response.content as Record<string, unknown>;
    const schema = (content["application/json"] as Record<string, unknown>).schema as Record<string, unknown>;
    expect(schema.type).toBe("array");
  });

  it("adds description for repeated endpoints", () => {
    const spec = buildOpenApiSpec(makeMap([{ count: 5 }]), "http://example.com");
    const op = spec.paths["/api/users"]["get"] as Record<string, unknown>;
    expect(op.description).toMatch(/5/);
  });
});

// ─── buildCurlSnippets ────────────────────────────────────────────────────────

describe("buildCurlSnippets", () => {
  it("generates one snippet per endpoint", () => {
    const snippets = buildCurlSnippets(makeMap([{}]));
    expect(snippets).toHaveLength(1);
    expect(snippets[0]).toContain("curl -X GET");
    expect(snippets[0]).toContain("http://example.com/api/users");
  });

  it("injects provided token into Authorization header", () => {
    const snippets = buildCurlSnippets(makeMap([{}]), "my_token");
    expect(snippets[0]).toContain("Authorization: Bearer my_token");
  });

  it("uses captured auth header when no token is provided", () => {
    const snippets = buildCurlSnippets(
      makeMap([{ requestHeaders: { authorization: "Bearer captured_tok" } }])
    );
    expect(snippets[0]).toContain("Authorization: Bearer captured_tok");
  });

  it("adds -d body and Content-Type for POST", () => {
    const snippets = buildCurlSnippets(
      makeMap([{
        method: "POST",
        pathname: "/api/login",
        url: "http://example.com/api/login",
        requestBody: { email: "a@b.com" },
      }])
    );
    expect(snippets[0]).toContain("-H \"Content-Type: application/json\"");
    expect(snippets[0]).toContain("-d '");
  });
});

// ─── toToolName ──────────────────────────────────────────────────────────────

describe("toToolName", () => {
  it("builds a snake_case name from verb and path", () => {
    expect(toToolName("GET", "/api/users")).toBe("get_api_users");
  });

  it("turns path params into by_<param>", () => {
    expect(toToolName("GET", "/api/posts/{id}")).toBe("get_api_posts_by_id");
  });

  it("lowercases the method for POST", () => {
    expect(toToolName("POST", "/api/login")).toBe("post_api_login");
  });

  it("names the root path", () => {
    expect(toToolName("GET", "/")).toBe("get_root");
  });
});

// ─── buildToolDefinitions ────────────────────────────────────────────────────

describe("buildToolDefinitions", () => {
  it("produces one tool per endpoint", () => {
    const tools = buildToolDefinitions(makeMap([{}]));
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("get_api_users");
    expect(tools[0].method).toBe("GET");
    expect(tools[0].pathTemplate).toBe("/api/users");
  });

  it("makes path params required string inputs", () => {
    const tools = buildToolDefinitions(
      makeMap([{ url: "http://example.com/api/posts/123", pathname: "/api/posts/123" }])
    );
    expect(tools[0].pathTemplate).toBe("/api/posts/{id}");
    expect(tools[0].input_schema.properties.id).toMatchObject({ type: "string" });
    expect(tools[0].input_schema.required).toContain("id");
  });

  it("adds query params as optional string inputs", () => {
    const tools = buildToolDefinitions(makeMap([{ queryParams: { page: "1" } }]));
    expect(tools[0].input_schema.properties.page).toMatchObject({ type: "string" });
    expect(tools[0].input_schema.required).not.toContain("page");
  });

  it("adds a required body schema for POST with a JSON body", () => {
    const tools = buildToolDefinitions(
      makeMap([{
        method: "POST",
        pathname: "/api/login",
        url: "http://example.com/api/login",
        requestBody: { email: "a@b.com", password: "pw" },
      }])
    );
    expect(tools[0].input_schema.required).toContain("body");
    expect(tools[0].input_schema.properties.body).toMatchObject({ type: "object" });
  });

  it("does not add a body for GET", () => {
    const tools = buildToolDefinitions(makeMap([{ requestBody: { spurious: true } }]));
    expect(tools[0].input_schema.properties.body).toBeUndefined();
    expect(tools[0].input_schema.required).not.toContain("body");
  });

  it("notes repeat observations in the description", () => {
    const tools = buildToolDefinitions(makeMap([{ count: 4 }]));
    expect(tools[0].description).toMatch(/4x/);
  });

  it("disambiguates colliding tool names", () => {
    // Two distinct raw paths that normalize to the same /api/items/{id} name.
    const tools = buildToolDefinitions(
      makeMap([
        { method: "GET", pathname: "/api/items/123", url: "http://example.com/api/items/123" },
        { method: "GET", pathname: "/api/items/456", url: "http://example.com/api/items/456" },
      ])
    );
    const names = tools.map((t) => t.name);
    expect(names).toContain("get_api_items_by_id");
    expect(names).toContain("get_api_items_by_id_2");
    expect(new Set(names).size).toBe(names.length);
  });
});
