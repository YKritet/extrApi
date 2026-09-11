# extrApi — MCP API Extractor

An MCP server that opens a real browser session, watches all API traffic while you browse, and exports a complete OpenAPI 3.0 spec. After the first session you only need your extracted token to drive the app from the terminal.

## What it does

1. **Open** a browser pointed at any web app
2. **Log in** manually (the browser window stays open for you)
3. **Capture** all XHR/fetch API calls as you use the app
4. **Export** an OpenAPI 3.0 JSON spec (and LLM-callable tool definitions)
5. **Extract** your session token (Bearer / cookies / localStorage) for headless reuse

## Browser backends: CDP-first, Playwright fallback

extrApi ships two independent browser-automation backends behind one shared
interface (`openSession` / `navigate` / `click` / `fill` / `pressKey` /
`getSnapshot` / `startCapture` / `stopCapture` / `extractSession` /
`closeSession`):

- **`src/session-cdp.ts` — the live path (default).** Drives a **real,
  already-installed** Chrome / Chromium / Brave / Edge binary by spawning it
  with `--remote-debugging-port` and talking raw Chrome DevTools Protocol over
  a WebSocket. No Playwright import, no bundled/flagged Chromium build — it is
  the browser you already use. `src/index.ts` wires the MCP tools to this
  backend.
- **`src/session.ts` — the Playwright fallback.** Same interface, implemented
  on the `playwright` package (`chromium.launch()`, Playwright's bundled
  Chromium). Useful when no standard Chrome install is present, on CI, or when
  you prefer Playwright's locators and load-state waiting.

Both backends are real and maintained (each has its own end-to-end test
suite). To switch the MCP server to the Playwright backend, change the import
at the top of `src/index.ts`:

```ts
// live path (default):
import { /* ... */ } from "./session-cdp.js";
// Playwright fallback — swap to:
import { /* ... */ } from "./session.js";
```

This is a source-level choice, not a runtime flag.

## Security boundaries (CDP live path)

- `findChrome()` only searches a fixed allowlist of standard install paths — no
  arbitrary binary is ever launched.
- `validateUrl()` restricts `open_session` / `navigate` to `http:` / `https:`
  (blocks `file:`, `javascript:`, `data:`, etc.).
- The CDP debugging port is always bound to `127.0.0.1`, never `0.0.0.0`, on a
  random port in the private range.
- Chrome runs against a throwaway `--user-data-dir` under the OS temp dir, so
  it never touches your real profile.
- Locator strings (CSS / `text=` / `label=` / `placeholder=`) and fill values
  are escaped through `JSON.stringify` before evaluation — no injection surface.
- The spawned Chrome child process is non-detached: it dies with the MCP server.

## Tools

| Tool | Description |
|---|---|
| `open_session` | Open browser at a URL, wait for manual login |
| `snapshot` | Return current URL + page text/ARIA to orient before acting |
| `navigate` | Navigate to a URL (absolute or relative) |
| `click` | Click an element (CSS / `text=` / `label=` / `placeholder=` locators) |
| `fill` | Type a value into an input |
| `press` | Press a keyboard key (Enter, Tab, Escape, ...) |
| `start_capture` | Begin intercepting XHR/fetch API traffic |
| `stop_capture` | Stop and summarize captured endpoints |
| `list_operations` | Return captured endpoints as LLM-callable tool definitions |
| `export_spec` | Write the captured endpoints as OpenAPI 3.0 JSON to a file |
| `get_session_token` | Extract Bearer token / cookies / auth localStorage |
| `replay_request` | Call an endpoint headlessly with a token (no browser) |
| `close_session` | Close the browser |

## Setup

```bash
npm install
npm run build
```

The default (CDP) backend needs a standard Chrome/Chromium/Brave/Edge install —
nothing else to download.

If you want to use the **Playwright fallback**, also install its browser once:

```bash
npx playwright install chromium
```

## Add to Claude Code (MCP)

```json
{
  "mcpServers": {
    "extrapi": {
      "command": "node",
      "args": ["/path/to/extrApi/dist/index.js"]
    }
  }
}
```

Or with `tsx` for development:

```json
{
  "mcpServers": {
    "extrapi": {
      "command": "npx",
      "args": ["tsx", "/path/to/extrApi/src/index.ts"]
    }
  }
}
```

## Example workflow

```
open_session("https://app.example.com")
→ browser opens, you log in

start_capture()
→ recording starts

[use the app: click around, submit forms, search...]

stop_capture()
→ "23 endpoint(s): ..."

export_spec(output_path="./api-spec.json")
→ OpenAPI 3.0 JSON written

get_session_token()
→ Bearer eyJhbGciOiJSUzI1NiJ9...

# From now on, call anything headlessly:
replay_request("GET", "https://app.example.com/api/users", token="eyJ...")
```

## Local demo (no browser, no credentials)

To see the export pipeline in action without opening a browser or hitting any
external site, run the offline demo. It feeds a sample set of captured
endpoints through the same export functions the MCP tools use and prints the
OpenAPI spec, curl snippets, and LLM tool definitions:

```bash
npm run demo
```
