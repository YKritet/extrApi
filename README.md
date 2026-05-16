# extrApi — MCP API Extractor

An MCP server that opens a Playwright browser session, watches all API traffic while you browse, and exports a complete OpenAPI 3.0 spec + curl snippets. After the first session you only need your extracted token to drive the app from the terminal.

## What it does

1. **Open** a browser pointed at any web app
2. **Log in** manually (the browser window stays open for you)
3. **Capture** all XHR/fetch API calls as you use the app
4. **Export** an OpenAPI JSON spec and curl snippets
5. **Extract** your session token (Bearer / cookies) for headless reuse

## Tools

| Tool | Description |
|---|---|
| `open_session` | Open browser at URL, wait for manual login |
| `start_capture` | Begin intercepting API traffic |
| `stop_capture` | Stop and summarize captured endpoints |
| `export_spec` | Output OpenAPI 3.0 JSON + curl snippets |
| `get_session_token` | Extract Bearer token / cookies for headless use |
| `replay_request` | Test an endpoint with a new token (no browser) |
| `close_session` | Close the browser |

## Setup

```bash
npm install
npx playwright install chromium
npm run build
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
→ "Found 23 unique endpoints"

export_spec(output_path="./api-spec.json")
→ OpenAPI JSON written + curl snippets shown

get_session_token()
→ Bearer eyJhbGciOiJSUzI1NiJ9...

# From now on, call anything headlessly:
replay_request("GET", "https://app.example.com/api/users", token="eyJ...")
```
