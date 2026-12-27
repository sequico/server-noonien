# Client setup

`server-noonien` speaks MCP over stdio, so any MCP client can spawn it. `noonien setup` detects the
client configuration on this machine, adds the `noonien` entry, backs an existing file up as
`<path>.bak` and prints the diff; `noonien setup --dry-run` prints the change without editing the
client file, `--force` overwrites an existing entry, `--client <id>` selects a client and `--print`
emits a snippet without editing the client file (the generic one when no client is detected). A
configuration that is not a JSON object, or whose entry section is malformed, is refused instead of
being overwritten. After editing a client configuration by hand, restart or reload the client so it
respawns the server.

## At a glance

| Client id        | Config shape                               | Section below                     |
| ---------------- | ------------------------------------------ | --------------------------------- |
| `claude-desktop` | `mcpServers.noonien`                       | [Claude Desktop](#claude-desktop) |
| `claude-code`    | `mcpServers.noonien`                       | [Claude Code](#claude-code)       |
| `cursor`         | `mcpServers.noonien`                       | [Cursor](#cursor)                 |
| `vscode`         | `servers.noonien` with `type: "stdio"`     | [VS Code](#vs-code)               |
| `zed`            | `context_servers.noonien.command`          | [Zed](#zed)                       |
| `windsurf`       | `mcpServers.noonien`                       | [Windsurf](#windsurf)             |
| `opencode`       | `mcp.servers.noonien` with `type: "local"` | [OpenCode](#opencode)             |

### Configuration paths

These are the paths `src/clients.ts` uses on Linux, macOS and Windows:

- **Claude Desktop** — Linux `~/.config/Claude/claude_desktop_config.json`; macOS
  `~/Library/Application Support/Claude/claude_desktop_config.json`; Windows
  `%APPDATA%\Claude\claude_desktop_config.json`.
- **Claude Code** — `~/.claude.json` on every platform.
- **Cursor** — `~/.cursor/mcp.json` on every platform.
- **VS Code** — Linux `~/.config/Code/User/mcp.json`; macOS
  `~/Library/Application Support/Code/User/mcp.json`; Windows `%APPDATA%\Code\User\mcp.json`.
- **Zed** — `~/.config/zed/settings.json` on every platform.
- **Windsurf** — `~/.codeium/windsurf/mcp_config.json` on every platform.
- **OpenCode** — `~/.config/opencode/opencode.json` on every platform.

On Windows `%APPDATA%` falls back to `%USERPROFILE%\AppData\Roaming`; `~` expands from `HOME`,
then `USERPROFILE`, then the OS home directory.

```sh
noonien setup --dry-run          # preview the detected client's diff
noonien setup                    # write it (backup kept as <path>.bak)
noonien setup --client cursor    # choose the client
noonien setup --print            # print only the JSON snippet
```

- The generated entry runs `npx -y server-noonien` over stdio with
  `NOONIEN_DIR=~/.noonien`. That `env` block is a **first-start migration input only**: on the first
  v2 start those v1 environment values migrate automatically into the versioned JSON settings file
  (`version: 2`, mode `0600`; an environment-only migration has no config backup) at
  `$NOONIEN_CONFIG_FILE`, otherwise `$XDG_CONFIG_HOME/noonien/config.json`, falling back to
  `~/.config/noonien/config.json`. Afterwards that JSON file is the single runtime source, and
  adding or changing `NOONIEN_*`/`NOONIEND_*` variables in the client snippet is ignored (reported
  as a migration hint by `status`/`doctor`). To change `dir`, `nodeId` or any other setting after
  first start, edit `config.json`. Add `NOONIEN_NODE_ID=<unique-name>` before the first start for a
  machine that participates in a mesh, or set `nodeId` in `config.json` on an existing install.
- Detection uses the first existing client config; `--client <id>` makes the
  choice explicit. A malformed existing JSON file is refused instead of
  overwritten.
- Every snippet below uses the entry name `noonien` and is identical in effect; differences are
  only the client's native configuration shape. Deprecated server aliases and the `memory` entry
  name are not written by `setup`.

The snippets below are the single copy of the client configurations; the setup table in the code is
checked against this document. Getting started points here instead of duplicating them.

`server-noonien --transport streamable-http` serves the same memory at `http://127.0.0.1:3001/mcp`
(legacy and modern protocol eras; the modern revision is `2026-07-28`) for clients that connect over
Streamable HTTP. The default tool profile is `full`. Authentication, scopes and tool profiles are
described in [`authentication.md`](authentication.md).

## Claude Desktop

```json
{
  "mcpServers": {
    "noonien": {
      "command": "npx",
      "args": ["-y", "server-noonien"],
      "env": { "NOONIEN_DIR": "~/.noonien" }
    }
  }
}
```

## Claude Code

```json
{
  "mcpServers": {
    "noonien": {
      "command": "npx",
      "args": ["-y", "server-noonien"],
      "env": { "NOONIEN_DIR": "~/.noonien" }
    }
  }
}
```

## Cursor

Install directly with the
[Cursor deeplink](cursor://anysphere.cursor-deeplink/mcp/install?name=noonien&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInNlcnZlci1ub29uaWVuIl0sImVudiI6eyJOT09OSUVOX0RJUiI6In4vLm5vb25pZW4ifX0%3D)
or add this snippet:

```json
{
  "mcpServers": {
    "noonien": {
      "command": "npx",
      "args": ["-y", "server-noonien"],
      "env": { "NOONIEN_DIR": "~/.noonien" }
    }
  }
}
```

## VS Code

Register it from the CLI with
`code --add-mcp '{"name":"noonien","command":"npx","args":["-y","server-noonien"],"env":{"NOONIEN_DIR":"~/.noonien"}}'`
or add this snippet:

```json
{
  "servers": {
    "noonien": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "server-noonien"],
      "env": { "NOONIEN_DIR": "~/.noonien" }
    }
  }
}
```

## Zed

```json
{
  "context_servers": {
    "noonien": {
      "command": {
        "path": "npx",
        "args": ["-y", "server-noonien"],
        "env": { "NOONIEN_DIR": "~/.noonien" }
      }
    }
  }
}
```

## Windsurf

```json
{
  "mcpServers": {
    "noonien": {
      "command": "npx",
      "args": ["-y", "server-noonien"],
      "env": { "NOONIEN_DIR": "~/.noonien" }
    }
  }
}
```

## OpenCode

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "noonien": {
        "type": "local",
        "command": ["npx", "-y", "server-noonien"],
        "environment": { "NOONIEN_DIR": "~/.noonien" }
      }
    }
  }
}
```

## After connecting

Restart or reload the client after editing its configuration, then verify the connection:

- The `noonien` server appears connected, and its tool list contains the 15 listed tools:
  `create_entities`, `create_relations`, `add_observations`, `delete_entities`,
  `delete_observations`, `delete_relations`, `read_graph`, `search_nodes`, `open_nodes`,
  `find_memory`, `edit_memory`, `decide_memory`, `import_graph`, `export_graph` and
  `validate_memory` (deprecated aliases remain callable but unlisted).
- Reading the resource `memory://guide` returns the markdown field guide.
- Calling the tool `read_graph` with `{}` returns `{"entities":[],"relations":[]}` on a new memory
  (or the seeded graph after an import/migration), as JSON text in `content` and as
  `structuredContent`.

```json
{ "name": "read_graph", "arguments": {} }
```

To share the same memory across machines, keep the same `dir` setting (default `~/.noonien`) for
the MCP server and `nooniend` on that machine (`nooniend` requires `backend: "file"`), and run one
daemon per machine or point every node at a shared `file`/`s3` area — see
[Getting started](getting-started.md#sharing-one-memory-across-machines).
