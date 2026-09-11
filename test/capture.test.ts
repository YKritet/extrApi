import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "http";
import { openSession, startCapture, stopCapture, navigate, closeSession, state } from "../src/session.js";
import { buildOpenApiSpec } from "../src/export.js";

// ─── Local test server ────────────────────────────────────────────────────────
//
// Serves a minimal SPA that fires three fetch calls on load, plus the API
// endpoints those calls hit. Fully self-contained so tests are deterministic
// without depending on any external site.

const TEST_PAGE = /* html */ `<!DOCTYPE html>
<html><head><title>loading</title></head><body>
<script>
Promise.all([
  fetch("/api/users").then(r => r.json()),
  fetch("/api/posts/1").then(r => r.json()),
  fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "alice@example.com", password: "hunter2" })
  }).then(r => r.json()),
]).then(() => { document.title = "done"; });
</script>
</body></html>`;

function createTestServer(): http.Server {
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url ?? "/").split("?")[0];
      const method = req.method ?? "GET";

      if (path === "/ready") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<!DOCTYPE html><html><body></body></html>");
        return;
      }

      if (path === "/") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(TEST_PAGE);
        return;
      }

      if (path === "/api/users" && method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: 1, name: "Alice" }, { id: 2, name: "Bob" }]));
        return;
      }

      if (path === "/api/posts/1" && method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: 1, title: "Hello World", body: "Test post", userId: 1 }));
        return;
      }

      if (path === "/api/login" && method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ token: "tok_test123", userId: 1 }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });
}

// ─── Test lifecycle ───────────────────────────────────────────────────────────

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = createTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await closeSession();
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("capture pipeline", () => {
  it("records all fetch calls made by the page", async () => {
    // Open to a blank page first so startCapture is attached before the SPA loads
    await openSession(`http://localhost:${port}/ready`);
    await startCapture();
    await navigate(`http://localhost:${port}/`);

    // Wait until the page's Promise.all resolves (title flips to 'done')
    await state.page!.waitForFunction(() => document.title === "done", { timeout: 10000 });

    const count = await stopCapture();
    expect(count).toBe(3);
  }, 30000);

  it("captures correct methods, paths, and status codes", () => {
    const endpoints = Array.from(state.endpoints.values());

    const users = endpoints.find((e) => e.pathname === "/api/users");
    expect(users).toBeDefined();
    expect(users!.method).toBe("GET");
    expect(users!.responseStatus).toBe(200);

    const posts = endpoints.find((e) => e.pathname === "/api/posts/1");
    expect(posts).toBeDefined();
    expect(posts!.method).toBe("GET");
    expect(posts!.responseStatus).toBe(200);

    const login = endpoints.find((e) => e.pathname === "/api/login");
    expect(login).toBeDefined();
    expect(login!.method).toBe("POST");
    expect(login!.responseStatus).toBe(200);
  });

  it("captures request and response bodies", () => {
    const endpoints = Array.from(state.endpoints.values());

    const login = endpoints.find((e) => e.pathname === "/api/login")!;
    expect(login.requestBody).toMatchObject({ email: "alice@example.com", password: "hunter2" });
    expect(login.responseBody).toMatchObject({ token: "tok_test123" });

    const users = endpoints.find((e) => e.pathname === "/api/users")!;
    expect(Array.isArray(users.responseBody)).toBe(true);
    expect((users.responseBody as Array<unknown>)).toHaveLength(2);
  });

  it("builds a valid OpenAPI 3.0.3 spec from captured endpoints", () => {
    const spec = buildOpenApiSpec(state.endpoints, state.targetOrigin) as Record<string, unknown>;

    expect(spec.openapi).toBe("3.0.3");
    expect((spec.info as Record<string, unknown>).title).toContain("localhost");

    const paths = spec.paths as Record<string, Record<string, unknown>>;

    expect(paths["/api/users"]).toBeDefined();
    expect(paths["/api/users"]["get"]).toBeDefined();

    // Numeric segment normalized to {id}
    expect(paths["/api/posts/{id}"]).toBeDefined();
    expect(paths["/api/posts/{id}"]["get"]).toBeDefined();

    expect(paths["/api/login"]).toBeDefined();
    expect(paths["/api/login"]["post"]).toBeDefined();
  });

  it("infers response schemas in the spec", () => {
    const spec = buildOpenApiSpec(state.endpoints, state.targetOrigin) as Record<string, unknown>;
    const paths = spec.paths as Record<string, Record<string, unknown>>;

    const usersOp = paths["/api/users"]["get"] as Record<string, unknown>;
    const usersResp = (usersOp.responses as Record<string, unknown>)["200"] as Record<string, unknown>;
    const usersSchema = ((usersResp.content as Record<string, unknown>)["application/json"] as Record<string, unknown>).schema as Record<string, unknown>;
    expect(usersSchema.type).toBe("array");

    const loginOp = paths["/api/login"]["post"] as Record<string, unknown>;
    expect(loginOp.requestBody).toBeDefined();
  });
});
