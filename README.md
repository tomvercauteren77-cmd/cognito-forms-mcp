# Cognito Forms MCP server (local, Windows-friendly)

A small [MCP](https://modelcontextprotocol.io) server that lets Claude Desktop / Claude Code on your laptop
query your Cognito Forms data through the **OData feed** and the **REST API**.
It runs locally over stdio. Your API key stays on your machine and goes only to cognitoforms.com.

## Tools

| Tool | What it does |
|---|---|
| `odata_list_entity_sets` | Service document: which feeds (forms / repeating sections) are available. Start here. |
| `odata_get_metadata` | `$metadata` CSDL. `listTypes=true` lists the types; `entityType="X"` returns only that type's fields. |
| `odata_query` | Query a feed with `$filter`, `$select`, `$expand`, `$orderby`, `$top`, `$skip`, `$count` (+ `$search`/`$apply` if supported). Follows `@odata.nextLink` up to `maxPages`. |
| `odata_get_next_page` | Fetch a `nextLink` returned earlier. |
| `cognito_list_forms` | `GET /forms` |
| `cognito_get_form_schema` | `GET /forms/{form}/schema` |
| `cognito_get_entry` | `GET /forms/{form}/entries/{id}` |
| `cognito_get_file` | `GET /files/{id}` (base64) |
| `cognito_create_entry` / `cognito_update_entry` / `cognito_delete_entry` | POST / PATCH / DELETE entries. **Disabled unless `COGNITO_ALLOW_WRITES=true`.** |
| `cognito_rest_request` | Call any API path on the same host (GET always; other methods need writes enabled). |

Requests can go only to the host in `COGNITO_BASE_URL`. The server retries automatically on HTTP 429 and 5xx responses.

## Easiest: one-click install (.mcpb)

1. Download `cognito-forms.mcpb` from the [latest release](https://github.com/tomvercauteren77-cmd/cognito-forms-mcp/releases/latest) (it is also in the repo root).
2. Double-click it (or drag it onto Claude Desktop → Settings → Extensions) and click **Install**.
3. Paste your Cognito Forms API key when asked. Turn on "Allow create/update/delete" only if you need it.

Claude Desktop runs the extension with its built-in Node.js, so you don't need to install anything else.

To rebuild the bundle after changing the code:
```powershell
npm install --omit=dev
npx @anthropic-ai/mcpb pack . cognito-forms.mcpb
```

## Manual setup on Windows

1. Install **Node.js 18+** (LTS) from https://nodejs.org, or run `winget install OpenJS.NodeJS.LTS`.
2. Clone or download this repo, e.g. to `C:\mcp\cognito-forms-mcp`, then in PowerShell:
   ```powershell
   cd C:\mcp\cognito-forms-mcp
   npm install
   ```
3. Create an API key in Cognito Forms: **Organization Settings → Integrations → API Keys**.
   Give it access to the forms you want and choose read-only or read/write scope.

### Claude Desktop

Edit `%APPDATA%\Claude\claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "cognito-forms": {
      "command": "node",
      "args": ["C:\\mcp\\cognito-forms-mcp\\server.js"],
      "env": {
        "COGNITO_API_KEY": "paste-your-key-here",
        "COGNITO_ALLOW_WRITES": "false"
      }
    }
  }
}
```

Restart Claude Desktop completely (quit it from the system tray).

### Claude Code

```powershell
claude mcp add cognito-forms --scope user -e COGNITO_API_KEY=paste-your-key-here -- node C:\mcp\cognito-forms-mcp\server.js
```

## Environment variables

| Variable | Default | |
|---|---|---|
| `COGNITO_API_KEY` | (required) | Sent as `Authorization: Bearer <key>` |
| `COGNITO_BASE_URL` | `https://www.cognitoforms.com/api` | |
| `COGNITO_ODATA_PATH` | `odata` | OData service root = base + this path |
| `COGNITO_ALLOW_WRITES` | `false` | Enables create/update/delete |
| `COGNITO_MAX_CHARS` | `100000` | Max size of a tool result |

## Testing

```powershell
$env:COGNITO_API_KEY="your-key"; npm run inspect
```
This opens the MCP Inspector in your browser so you can call each tool by hand.

## Example prompts

- "List my Cognito Forms OData feeds and show the fields of the Registration form."
- "How many ContactUs entries were submitted this month? Group them by Topic."
- "Show the 10 most recent orders over €100 with name and email."

## Troubleshooting

- **401/403**: the key is wrong, or it lacks access to that form.
- **404 on OData**: check the service root by opening `https://www.cognitoforms.com/api/odata/` with the key.
  If Cognito uses a different path for your account, set `COGNITO_ODATA_PATH`.
- Logs: Claude Desktop writes them to `%APPDATA%\Claude\logs\mcp-server-cognito-forms.log`.
