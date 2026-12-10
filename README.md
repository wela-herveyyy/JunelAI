# ERPNext MCP Server

MCP server for ERPNext / Frappe — query documents, create records, run reports, and call whitelisted API methods from **Cursor**, **Antigravity IDE**, and other MCP clients.

**Author:** [Hervey Geralph Mapano](https://github.com/herveyyy)

## Requirements

- Node.js 18+
- ERPNext / Frappe instance
- ERPNext credentials (API key + secret recommended; SID also supported)

## Setup

### 1. Install

```bash
git clone <your-repo-url>
cd erpnext-mcp-server
npm install
npm run build
```

### 2. User profile

```bash
npm run setup-profile
```

Or non-interactive:

```bash
npm run setup-profile -- \
  --full-name "Your Name" \
  --work-email "you@example.com" \
  --position "Your Role" \
  --company "Your Company" \
  --department "Your Department"
```

### 3. ERPNext auth

API key + secret (recommended, does not expire like a browser SID):

```bash
npm run setup-auth -- --api-key YOUR_KEY --api-secret YOUR_SECRET --url https://erp.livro.systems --json
```

SID remains the default HTTP header (`Authorization: Bearer <SID>`). Use it when you do not have API keys:

```bash
npm run setup-sid
```

Saves credentials to `~/.erpnext-mcp/credentials.json`. Re-run `setup-sid` when the session expires.

Other commands: `npm run verify-auth`, `npm run export-mcp-config`

### Browser sign-in for remote MCP clients

OAuth-capable remote MCP clients, including supported ChatGPT, Claude, and Gemini
integrations, can sign in through Frappe instead of sending a SID in their MCP
configuration. Enable it on the HTTP server with:

```env
MCP_TRANSPORT=http
MCP_HOST=0.0.0.0
MCP_OAUTH_PUBLIC_URL=https://mcp.example.com/mcp
MCP_OAUTH_ERPNEXT_URL=https://your-frappe-site.example.com
MCP_FRAPPE_CLIENT_ID=your-frappe-oauth-client-id
MCP_FRAPPE_CLIENT_SECRET=your-frappe-oauth-client-secret
```

In Frappe, create an **OAuth Client** with grant type **Authorization Code**,
response type **Code**, and scope `all`. Set both its redirect URIs and default
redirect URI to `https://mcp.example.com/oauth/frappe/callback`, using your
actual public server origin. Copy its generated client ID and secret into the
server environment; keep the secret private.

Set these in the server process environment and run `npm run start:http`; the
server does not automatically load `.env` files. Put it behind HTTPS and
configure the public URL and MCP path to match. The proxy must route both
`/.well-known/oauth-protected-resource` and
`/.well-known/oauth-protected-resource/mcp`, as well as both
`/.well-known/oauth-authorization-server` and
`/.well-known/oauth-authorization-server/mcp`, plus `/authorize`, `/token`,
`/register`, `/revoke`, `/oauth/frappe/start`, and `/oauth/frappe/callback` to
the same server instance.
The Frappe URL is set by the server operator, not the client; it must use HTTPS
(HTTP is allowed only for localhost development). Add the public `/mcp` URL
as a remote MCP connector in the client. The client must support MCP OAuth
discovery and dynamic client registration. Frappe handles sign-in, consent and
any required OTP on its own pages. Client and plan availability varies by provider.

For Antigravity's `mcp_config.json`:

```json
{
  "mcpServers": {
    "erpnext": { "serverUrl": "https://mcp.example.com/mcp" }
  }
}
```

In ChatGPT, add the same URL as a custom MCP connector and complete the
authorization prompt. Gemini CLI uses `httpUrl` for Streamable HTTP instead of
Antigravity's `serverUrl`.

JunelAI does not use or store the Frappe SID or password. It keeps Frappe
OAuth access and refresh tokens in memory to call Frappe as the signed-in user,
and issues separate MCP tokens to the client. OAuth clients, sessions, and
tokens are lost on restart, so reconnect and sign in again. Run a single server
instance: in-memory OAuth state is not shared between replicas. If a client
retains an invalid registration after a restart, remove and re-add the
connection. Revoked or
expired Frappe authorization can also require signing in again.
HTTP session profiles and schema caches are isolated in memory per MCP session.
Existing SID and API-key configuration remains available.

### School ERPNext URL for SID and API-key clients

For direct SID or API-key authentication, set the school URL in **your MCP client config**. Browser OAuth instead uses the server-configured Frappe URL above.

| Transport | Where to set the school URL |
| --- | --- |
| **HTTP** (`url` / `serverUrl`) | `headers.X-ERPNext-URL` |
| **Stdio** (`command` / `args`) | `env.X_ERPNEXT_URL` in `mcp.json` |

Example schools: `https://erp.livro.systems`, `https://school-a.example.com`.

Credentials file (`~/.erpnext-mcp/credentials.json`) still stores `ERPNEXT_URL` for setup scripts; `export-mcp-config` maps it to `X_ERPNEXT_URL` / `X-ERPNext-URL` in client config.

### 4. Cursor

Edit `~/.cursor/mcp.json` (Windows: `%APPDATA%\Cursor\User\globalStorage\cursor.mcp\mcp.json`):

```json
{
  "mcpServers": {
    "erpnext": {
      "command": "node",
      "args": [
        "C:/Users/hmapa/Documents/PROJECTS/MCPs/erpnext-mcp-server/build/index.js"
      ],
      "env": {
        "X_ERPNEXT_URL": "https://erp.livro.systems",
        "ERPNEXT_SID": "your-session-id-from-browser-cookies"
      }
    }
  }
}
```

- Replace `args` with the absolute path to your clone.
- Get `ERPNEXT_SID` from `npm run setup-sid`, or use `ERPNEXT_CREDENTIALS_FILE` instead:

```json
"env": {
  "X_ERPNEXT_URL": "https://erp.livro.systems",
  "ERPNEXT_CREDENTIALS_FILE": "C:/Users/hmapa/.erpnext-mcp/credentials.json"
}
```

Reload Cursor (**Developer: Reload Window**), then confirm **erpnext** is connected under MCP.

### 5. Antigravity IDE / Antigravity CLI

Generate client configuration after setting up ERPNext credentials:

```bash
npm run export-mcp-config
npm run export-mcp-config -- --http
```

The first command generates local stdio configuration using `node build/index.js`;
the second generates HTTP configuration. Merge the `mcpServers` object from
`~/.erpnext-mcp/client-configs/antigravity.mcp_config.json` into your global
`~/.gemini/config/mcp_config.json` or workspace `.agents/mcp_config.json`.
For a hosted server, replace `serverUrl` with your HTTPS `/mcp` endpoint.
Keep the generated `Authorization` and `X-ERPNext-URL` headers. These snippets
contain credentials; keep them private. Refresh MCP servers in the IDE or use
`/mcp` in the CLI. The exporter does not modify your active client configuration.

[Antigravity IDE](https://antigravity.google/docs/mcp) and Antigravity CLI (`agy`) use **`serverUrl`** (not `url`) for remote MCP servers.

**Config file:**

| Product | Path |
| --- | --- |
| Antigravity IDE (global) | `~/.gemini/config/mcp_config.json` |
| Antigravity CLI (global) | `~/.gemini/config/mcp_config.json` |
| Workspace override | `.agents/mcp_config.json` in project root |

**Setup in the IDE:** Agent panel → `...` → **MCP Servers** → **Manage MCP Servers** → **View raw config** → save → refresh MCP servers.

**Setup in the CLI:** Type `/mcp` inside the prompt panel to open the interactive MCP Manager, or edit the config file directly.

#### Local stdio (recommended for dev)

Credentials stay on your machine (`~/.erpnext-mcp/credentials.json`):

```json
{
  "mcpServers": {
    "erpnext": {
      "command": "node",
      "args": [
        "C:/Users/hmapa/Documents/PROJECTS/MCPs/erpnext-mcp-server/build/index.js"
      ],
      "env": {
        "X_ERPNEXT_URL": "https://erp.livro.systems",
        "ERPNEXT_CREDENTIALS_FILE": "C:/Users/hmapa/.erpnext-mcp/credentials.json"
      }
    }
  }
}
```

#### Remote Streamable HTTP (Coolify / hosted)

Start the server with `MCP_TRANSPORT=http` (see [URL transport](#url-transport-streamable-http) below). Point Antigravity at the public URL:

```json
{
  "mcpServers": {
    "erpnext": {
      "serverUrl": "https://mcp.yourdomain.com/mcp",
      "headers": {
        "Authorization": "token YOUR_API_KEY:YOUR_API_SECRET",
        "X-ERPNext-URL": "https://erp.livro.systems"
      }
    }
  }
}
```

SID is still the default if you omit the API key — send `Authorization: Bearer YOUR_ERPNEXT_SID` instead.

Local HTTP test (`npm run start:http`):

```json
{
  "mcpServers": {
    "erpnext": {
      "serverUrl": "http://127.0.0.1:3100/mcp",
      "headers": {
        "Authorization": "token YOUR_API_KEY:YOUR_API_SECRET",
        "X-ERPNext-URL": "https://erp.livro.systems"
      }
    }
  }
}
```

#### Antigravity vs Cursor

| | Cursor | Antigravity IDE / CLI |
| --- | --- | --- |
| Config file | `~/.cursor/mcp.json` | `~/.gemini/config/mcp_config.json` |
| Remote URL key | `url` | **`serverUrl`** |
| Transport | Streamable HTTP | Streamable HTTP only — **not** legacy SSE-only |
| Server key | e.g. `erpnext` | Lowercase alphanumeric (`erpnext`) |
| Tool limit | ~16 per server in UI | ~50 total recommended |
| Verify | Reload Cursor window | `/mcp` in CLI or refresh in IDE |

Do **not** use `"url"`, `"httpUrl"`, or `"transport": { "type": "sse" }` in Antigravity — use `serverUrl` with a Streamable HTTP endpoint.

When `ERPNEXT_SID` expires, run `npm run setup-sid` and update the `Authorization` header.

> **Known issue (Antigravity CLI):** Some versions discover tools but fail to invoke them ([antigravity-cli#71](https://github.com/google-antigravity/antigravity-cli/issues/71)). Workaround: use Antigravity IDE or Cursor until the CLI fix ships.

#### Antigravity SDK (Gemini API)

For code (not the IDE), register the server in `interactions.create` with `environment: "remote"`:

```python
interaction = client.interactions.create(
    agent="antigravity-preview-05-2026",
    input="get my open sprint backlog items",
    environment="remote",
    tools=[{
        "type": "mcp_server",
        "name": "erpnext",
        "url": "https://mcp.yourdomain.com/mcp",
        "headers": {"Authorization": "token YOUR_API_KEY:YOUR_API_SECRET", "X-ERPNext-URL": "https://erp.livro.systems"},
    }],
)
```

See [Antigravity agent docs](https://ai.google.dev/gemini-api/docs/antigravity-agent). Tool `name` must be lowercase alphanumeric. Optional: `allowed_tools` to limit exposed tools.

### URL transport (Streamable HTTP)

This server exposes **Streamable HTTP** at `/mcp` (`POST` / `GET` / `DELETE` / `OPTIONS`). Use it for Cursor URL config, Coolify, or any remote MCP client.

CORS is enabled by default (`Access-Control-Allow-Origin: *`). Restrict with `MCP_CORS_ORIGIN=https://yourdomain.com` if needed. The `Mcp-Session-Id` header is exposed for browser-based clients (Antigravity IDE, MCP Inspector).

Run the MCP server as a local HTTP endpoint and connect with a `url` instead of `command`/`args`:

**1. Start the HTTP server** (no school URL on the server — clients send `X-ERPNext-URL`):

```bash
npm run start:http
```

Defaults: `http://127.0.0.1:3100/mcp`. Override with env or flags:

```bash
npm run start:http -- --host 127.0.0.1 --port 3100 --path /mcp
```

On **localhost**, auth is optional. On **public binds** (`0.0.0.0`, Coolify, etc.) the client must send credentials: API key (`token`) or SID (`Bearer`, default).

**2. Point Cursor at the URL** in `mcp.json` (API key from `npm run setup-auth`, or SID from `npm run setup-sid`):

```json
{
  "mcpServers": {
    "erpnext": {
      "url": "http://127.0.0.1:3100/mcp",
      "headers": {
        "Authorization": "token YOUR_API_KEY:YOUR_API_SECRET",
        "X-ERPNext-URL": "https://erp.livro.systems"
      }
    }
  }
}
```

Default SID option:

```json
"headers": {
  "Authorization": "Bearer YOUR_ERPNEXT_SID",
  "X-ERPNext-URL": "https://erp.livro.systems"
}
```

Or interpolate from env:

```json
"headers": {
  "Authorization": "token ${env:ERPNEXT_API_KEY}:${env:ERPNEXT_API_SECRET}"
}
```

Generate a URL config snippet (pulls sid from credentials file):

```bash
npm run export-mcp-config -- --http
npm run export-mcp-config -- --http --port 3100
```

#### Coolify / public deploy

Server env (Coolify → Environment Variables):

| Variable | Example | Notes |
| -------- | ------- | ----- |
| `MCP_TRANSPORT` | `http` | Required |
| `MCP_HOST` | `0.0.0.0` | Bind inside container |
| `MCP_PORT` | `3000` | Match exposed port (or use Coolify `PORT`) |
| `MCP_CORS_ORIGIN` | `*` | CORS allowed origin (default `*`; restrict in production) |

You do **not** need a school ERPNext URL or credentials on the server — each client sends `X-ERPNext-URL` and either `Authorization: token <API_KEY>:<API_SECRET>` or `Authorization: Bearer <ERPNEXT_SID>`.

Start command: `node build/index.js` (after `npm install && npm run build`).

Client `mcp.json`:

```json
{
  "mcpServers": {
    "erpnext": {
      "url": "https://mcp.yourdomain.com/mcp",
      "headers": {
        "Authorization": "token YOUR_API_KEY:YOUR_API_SECRET",
        "X-ERPNext-URL": "https://erp.livro.systems"
      }
    }
  }
}
```

SID default (expires; refresh with `npm run setup-sid`):

```json
"Authorization": "Bearer YOUR_ERPNEXT_SID"
```

For **Antigravity IDE**, use `serverUrl` instead of `url` — see [Antigravity IDE](#5-antigravity-ide) above.

If a tool is missing (Cursor shows ~16 tools max), run:

```bash
npm run fix-cursor-mcp
```

That adds an `erpnext-fields` entry for `get_doctype_fields`. Reload Cursor again.

### 6. Domain skills (Cursor, Claude, Gemini, OpenCode)

```bash
npm run install-skills
```

Copies `.cursor/skills/` and `.cursor/memory-lane/` into each client’s project folder:


| Client          | Skills path         |
| --------------- | ------------------- |
| Cursor          | `.cursor/skills/`   |
| Antigravity IDE | `.agents/skills/` or `.gemini/skills/` (via `install-skills`) |
| Claude          | `.claude/skills/`   |
| Gemini CLI      | `.gemini/skills/`   |
| OpenCode        | `.opencode/skills/` |


Options:

```bash
npm run install-skills -- --clients cursor,claude
npm run install-skills -- --scope user
```

Reload the AI client after installing.

### Verify

In chat:

```
Call check_auth on erpnext, then get_user_profile with sync true.
```

Or:

```bash
npm run verify-auth
```

## Usage

Typical flow in chat:

1. `**get_user_profile**` (`sync: true`) — who you are in ERPNext (employee, email, department).
2. `**get_doctype_schema**` — field names for the DocType you need (cached after first fetch).
3. `**get_documents**` / `**get_document**` — read records.
4. `**create_document**` / `**update_document**` — write changes.
5. `**note_document**` — add a timeline comment on a task, leave, sprint backlog, etc.
6. `**submit_document**` / `**cancel_document**` — workflow actions on submittable DocTypes.

Auth is lazy — you do not need `**check_auth**` before every call. Use it only when the session fails or you want to confirm login.

### Example prompts

```
get_user_profile with sync true, then get_doctype_schema for Sprint Backlogs
```

```
get_documents for Sprint Backlogs with filters dev_assignee = me, limit 10
```

```
get_document for Leave Application HR-LAP-2026-00547
```

```
note_document on Sprint Backlogs SPB-01010 with message "Ready for QA"
```

```
create_document Leave Application with data for vacation leave next Monday
```

Domain-specific workflows live in `.cursor/skills/` (leave, tasks, comments, salary, etc.). Install them for all supported clients with `npm run install-skills`.

## Tools


| Tool                   | Description                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------- |
| `get_user_profile`     | Logged-in profile (name, email, employee). **Call first** in most workflows.        |
| `update_user_profile`  | Update local profile overrides (`fullName`, `workEmail`, `department`, …).          |
| `check_auth`           | Verify ERPNext session (optional; auth retries automatically on errors).            |
| `get_doctypes`         | List all DocTypes on the site.                                                      |
| `get_doctype_schema`   | Cached DocType fields/types/sample. Use before building queries.                    |
| `list_doctype_schemas` | List DocTypes already cached under `~/.erpnext-mcp/doctypes/`.                      |
| `get_doctype_fields`   | Infer fields from one sample document (prefer `get_doctype_schema`).                |
| `get_documents`        | Query documents: `doctype`, optional `filters`, `fields`, `limit`.                  |
| `get_document`         | Fetch one document by `doctype` + `name` (includes child tables).                   |
| `create_document`      | Create a draft: `doctype` + `data`.                                                 |
| `update_document`      | Update a document: `doctype`, `name`, `data`.                                       |
| `note_document`        | Timeline note: `doctype`, `name`, `data: { message, author_name?, author_email? }`. |
| `submit_document`      | Submit a submittable document (`docstatus` → 1).                                    |
| `cancel_document`      | Cancel a submitted document (`docstatus` → 2).                                      |
| `delete_document`      | Permanently delete a document (cancel submitted docs first).                        |
| `call_method`          | Call any whitelisted Frappe method (`method`, optional `args`, `http_method`).      |
| `run_report`           | Run an ERPNext report by `report_name` with optional `filters`.                     |


Set `verbose: true` on create/update/submit/cancel/note tools to get the full document in the response.

## Resources


| URI                                  | Description                    |
| ------------------------------------ | ------------------------------ |
| `erpnext://user-profile`             | User profile JSON              |
| `erpnext://doctype-schemas`          | List of cached DocType schemas |
| `erpnext://doctype-schema/{doctype}` | Schema for one DocType         |
| `erpnext://DocTypes`                 | All DocTypes                   |
| `erpnext://{doctype}/{name}`         | Single document JSON           |


## GitHub trust scan

[Snyk Agent Scan](https://github.com/snyk/agent-scan) (formerly mcp-scan) checks this server’s tool descriptions for prompt injection, tool poisoning, and cross-server escalation. [`.github/workflows/mcp-security.yml`](.github/workflows/mcp-security.yml) runs that check on push, pull request, and nightly. It only starts the server built in the job (`node build/index.js`). It does not execute third-party MCP configs.

Add a repository secret named `SNYK_TOKEN` (Snyk account → API Token). The check fails until that secret exists. Results are uploaded as the `mcp-scan-results` artifact. `--ci` fails the job when a risk or a scan error remains.

Tool-description hashes are stored in `.github/mcp-scan-state`. After the first green run, commit that file so later scans flag a changed description (an MCP rug pull).

To audit some other server before you install it, point the scanner at that config from a disposable machine or container. The scan starts whatever command the config names.

```bash
uvx --python 3.13 snyk-agent-scan@0.6.7 inspect path/to/mcp.json
uvx --python 3.13 snyk-agent-scan@0.6.7 --ci --dangerously-run-mcp-servers path/to/mcp.json
```

Use `--dangerously-run-mcp-servers` only after you have read the command and arguments in that config.

## License

MIT — see [LICENSE](./LICENSE).
