# AgenticLeaf

Self-hosted, agent-first LaTeX compilation engine and Git-backed project store exposing both Overleaf CLSI-compatible REST endpoints and a native Model Context Protocol (MCP) server.

---

## Prerequisites

- **Node.js** `>= 20` (tested on Node 20.x and 22.x LTS)
- **Git** (`git` available on `PATH`)
- **Tectonic** (`tectonic` on `PATH`, `~/.local/bin/tectonic`, or configured via `TECTONIC_PATH`)
  - Optional alternative compilers if selected per project/request: `pdflatex`, `xelatex`, `lualatex`

## Installation

```bash
git clone https://github.com/VarunChopra11/AgenticLeaf.git
cd AgenticLeaf
npm ci --omit=dev   # or `npm install` for development and tests
```

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3013` | HTTP port for the REST API server |
| `HOST` | `127.0.0.1` | Bind address for the REST API server |
| `AGENTICLEAF_DATA_DIR` | `<repo>/data/projects` | Directory where Git-backed project repositories are stored |
| `TECTONIC_PATH` | `~/.local/bin/tectonic` (if present) else `tectonic` | Path or binary name for the Tectonic compiler |
| `AGENTICLEAF_COMPILER` | `tectonic` | Default compiler checked at startup and used when unspecified (`tectonic`, `pdflatex`, `xelatex`, `lualatex`) |
| `AGENTICLEAF_API_KEY` | *(unset)* | Optional Bearer token required on all REST endpoints except `GET /health` |

On startup (`serve` and `mcp`), AgenticLeaf verifies that `git` and the configured compiler are executable, failing fast with an actionable error if either is missing. Both servers handle `SIGINT` and `SIGTERM` for graceful shutdown.

---

## Multi-Machine Deployment

### 1. PM2

```bash
PORT=3013 \
HOST=127.0.0.1 \
AGENTICLEAF_DATA_DIR=/var/lib/agenticleaf/projects \
TECTONIC_PATH=/usr/local/bin/tectonic \
AGENTICLEAF_API_KEY=replace-with-strong-random-token \
pm2 start bin/agenticleaf.js --name agenticleaf -- serve
```

### 2. systemd

Create `/etc/systemd/system/agenticleaf.service`:

```ini
[Unit]
Description=AgenticLeaf LaTeX Engine
After=network.target

[Service]
Type=simple
User=agenticleaf
WorkingDirectory=/opt/agenticleaf
Environment=PORT=3013
Environment=HOST=127.0.0.1
Environment=AGENTICLEAF_DATA_DIR=/var/lib/agenticleaf/projects
Environment=TECTONIC_PATH=/usr/local/bin/tectonic
Environment=AGENTICLEAF_API_KEY=replace-with-strong-random-token
ExecStart=/usr/bin/node /opt/agenticleaf/bin/agenticleaf.js serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now agenticleaf
```

### 3. Docker

```dockerfile
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl ca-certificates tar \
  && curl --proto '=https' --tlsv1.2 -fsSL https://drop-sh.fullyjustified.net | sh \
  && mv tectonic /usr/local/bin/tectonic \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .

ENV HOST=0.0.0.0 PORT=3013 AGENTICLEAF_DATA_DIR=/data/projects TECTONIC_PATH=/usr/local/bin/tectonic
VOLUME ["/data/projects"]
EXPOSE 3013

CMD ["node", "bin/agenticleaf.js", "serve"]
```

```bash
docker build -t agenticleaf .
docker run -d --name agenticleaf \
  -p 127.0.0.1:3013:3013 \
  -v agenticleaf_data:/data/projects \
  -e AGENTICLEAF_API_KEY=replace-with-strong-random-token \
  agenticleaf
```

---

## MCP Configuration (`stdio`)

AgenticLeaf exposes 14 MCP tools over `stdio`. Configure your MCP client to spawn `bin/agenticleaf.js mcp`:

**YAML (e.g., Hermes Agent):**
```yaml
mcpServers:
  agenticleaf:
    command: "node"
    args:
      - "/path/to/AgenticLeaf/bin/agenticleaf.js"
      - "mcp"
    env:
      AGENTICLEAF_DATA_DIR: "/path/to/data/projects"
      TECTONIC_PATH: "tectonic"
```

**JSON (e.g., Claude Desktop / generic MCP clients):**
```json
{
  "mcpServers": {
    "agenticleaf": {
      "command": "node",
      "args": ["/path/to/AgenticLeaf/bin/agenticleaf.js", "mcp"],
      "env": {
        "AGENTICLEAF_DATA_DIR": "/path/to/data/projects",
        "TECTONIC_PATH": "tectonic"
      }
    }
  }
}
```

Available tools: `create_project`, `list_projects`, `get_project`, `read_project_file`, `write_project_file`, `patch_project_file`, `delete_project_file`, `get_project_diff`, `compile_project`, `get_compile_diagnostics`, `export_pdf`, `export_project_zip`, `tailor_resume`, `validate_pdf`. See [`docs/MCP.md`](docs/MCP.md) for argument schemas.

---

## CLI Reference

```bash
# Start REST API server (default 127.0.0.1:3013)
node bin/agenticleaf.js serve [--port 3013] [--host 127.0.0.1]

# Start MCP stdio server
node bin/agenticleaf.js mcp

# Compile an existing project
node bin/agenticleaf.js compile <projectId> [--compiler tectonic] [--root main.tex]

# Tailor a project resume to a job description file or inline string
node bin/agenticleaf.js tailor <projectId> --jd path/to/job_description.txt
```

---

## REST API Reference

When `AGENTICLEAF_API_KEY` is set, include `Authorization: Bearer <token>` on every request except `GET /health`.

| Method & Path | Purpose |
|---|---|
| `GET /health` | Liveness/readiness probe (unauthenticated) |
| `POST /project/:projectId/compile` | Overleaf CLSI-compatible compile endpoint |
| `GET /project/:projectId/output/:filename` | Stream compiled output artifact (`.pdf`, `.log`, etc.) |
| `DELETE /project/:projectId` | Delete a project |
| `GET /api/projects` | List all projects |
| `POST /api/projects` | Create a new Git-backed project |
| `GET /api/projects/:id` | Get project metadata and file list |
| `GET /api/projects/:id/files/*filepath` | Read a project file |
| `POST /api/projects/:id/files/*filepath` | Write/overwrite a file and commit to Git |
| `PATCH /api/projects/:id/files/*filepath` | Apply exact string replacement and commit to Git |
| `DELETE /api/projects/:id/files/*filepath` | Delete a file and commit removal to Git |
| `GET /api/projects/:id/diff` | Inspect Git diff (`?fromCommit=&toCommit=`) |
| `POST /api/projects/:id/compile` | Compile a project and return diagnostics |
| `GET /api/projects/:id/diagnostics` | Parse diagnostics from the latest compilation log |
| `GET /api/projects/:id/export/pdf` | Download compiled PDF |
| `GET /api/projects/:id/export/zip` | Download project files as a ZIP archive |
| `POST /api/projects/:id/tailor-resume` | Tailor resume to a job description and validate PDF |

See [`docs/API.md`](docs/API.md) for request/response payloads.

---

## Security Notes

- **Network Exposure**: The server binds to `127.0.0.1` by default. If you bind `HOST=0.0.0.0` or expose the service across machines, always configure `AGENTICLEAF_API_KEY` and place the service behind a TLS-terminating reverse proxy.
- **Path & Symlink Containment**: `PathSanitizer` rejects null bytes, absolute paths, `..` traversal (both `/` and `\` separators), and resolves symlinks (including dangling symlinks) via `fs.realpathSync`/`fs.lstatSync` to block symlink escapes outside project roots.
- **Archive & Repo Protection**: `importZip` validates all archive entries in a pre-pass before extracting any file, rejecting Zip Slip paths, symbolic links, and writes to `.git/` or `.metadata.json`. Direct file mutations to `.git/` and `.metadata.json` are likewise blocked.
- **Concurrency & Execution**: Per-project async mutex queues serialize file writes, patches, deletions, ZIP imports/exports, and Git operations. Compiler invocations use `child_process.spawn` without a shell (`shell: false`), enforce hard timeouts, and never add `.` to `PATH`.

---

## Testing & License

```bash
npm test          # Unit & integration test suite
npm run test:e2e  # End-to-end verification workflow
```

Licensed under [AGPL-3.0](LICENSE). Upstream Overleaf Community Edition attribution is documented in [NOTICE](NOTICE).
