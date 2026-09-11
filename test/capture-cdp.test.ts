import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "http";
import { openSession, startCapture, stopCapture, navigate, extractSession, closeSession, state } from "../src/session-cdp.js";
import { buildOpenApiSpec } from "../src/export.js";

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
      if (path === "/session-test") {
        res.writeHead(200, {
          "Content-Type": "text/html",
          "Set-Cookie": "session_id=abc123; Path=/",
        });
        res.end(/* html */ `<!DOCTYPE html><html><body><script>
          localStorage.setItem("auth_token", "ls_test456");
          fetch("/api/profile", { headers: { Authorization: "Bearer tok_test123" } })
            .then(r => r.json())
            .then(() => { document.title = "profile-done"; });
        </script></body></html>`);
        return;
      }
      if (path === "/api/profile" && method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: 1, name: "Alice" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
}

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

describe("CDP capture pipeline", () => {
  it("records all fetch calls made by the page", async () => {
    await openSession(`http://localhost:${port}/ready`);
    await startCapture();
    await navigate(`http://localhost:${port}/`);

    // Wait for the page's Promise.all to resolve (title flips to 'done')
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = setInterval(async () => {
        try {
          const done = state.endpoints.size >= 3;
          if (done || Date.now() > deadline) {
            clearInterval(poll);
            done ? resolve() : reject(new Error("Timed out waiting for 3 endpoints"));
          }
        } catch (e) { clearInterval(poll); reject(e); }
      }, 200);
    });

    const count = await stopCapture();
    expect(count).toBe(3);
  }, 30000);

  it("captures correct methods, paths, and status codes", () => {
    const endpoints = Array.from(state.endpoints.values());

    const users = endpoints.find(e => e.pathname === "/api/users");
    expect(users).toBeDefined();
    expect(users!.method).toBe("GET");
    expect(users!.responseStatus).toBe(200);

    const posts = endpoints.find(e => e.pathname === "/api/posts/1");
    expect(posts).toBeDefined();
    expect(posts!.method).toBe("GET");
    expect(posts!.responseStatus).toBe(200);

    const login = endpoints.find(e => e.pathname === "/api/login");
    expect(login).toBeDefined();
    expect(login!.method).toBe("POST");
    expect(login!.responseStatus).toBe(200);
  });

  it("captures request and response bodies", () => {
    const endpoints = Array.from(state.endpoints.values());

    const login = endpoints.find(e => e.pathname === "/api/login")!;
    expect(login.requestBody).toMatchObject({ email: "alice@example.com", password: "hunter2" });
    expect(login.responseBody).toMatchObject({ token: "tok_test123" });

    const users = endpoints.find(e => e.pathname === "/api/users")!;
    expect(Array.isArray(users.responseBody)).toBe(true);
    expect(users.responseBody as unknown[]).toHaveLength(2);
  });

  it("builds a valid OpenAPI 3.0.3 spec from CDP-captured endpoints", () => {
    const spec = buildOpenApiSpec(state.endpoints, state.targetOrigin) as Record<string, unknown>;

    expect(spec.openapi).toBe("3.0.3");
    const paths = spec.paths as Record<string, Record<string, unknown>>;

    expect(paths["/api/users"]?.["get"]).toBeDefined();
    expect(paths["/api/posts/{id}"]?.["get"]).toBeDefined();
    expect(paths["/api/login"]?.["post"]).toBeDefined();
  });

  it("extracts cookies, localStorage, and bearer token from the live session", async () => {
    await openSession(`http://localhost:${port}/session-test`);
    await startCapture();
    await navigate(`http://localhost:${port}/session-test`);

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = setInterval(() => {
        const done = state.endpoints.size >= 1;
        if (done || Date.now() > deadline) {
          clearInterval(poll);
          done ? resolve() : reject(new Error("Timed out waiting for /api/profile"));
        }
      }, 200);
    });

    const session = await extractSession();

    expect(session.cookies.session_id).toBe("abc123");
    expect(session.localStorage.auth_token).toBe("ls_test456");
    expect(session.bearerToken).toBe("tok_test123");
    expect(session.origin).toBe(`http://localhost:${port}`);
  }, 30000);
});
