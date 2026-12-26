# Client setup

`server-noonien` speaks MCP over stdio, so any MCP client can spawn it. `noonien setup` detects the
client configuration on this machine, adds the `noonien` entry, backs an existing file up as
`<path>.bak` and prints the diff; `noonien setup --dry-run` prints the change without editing the
client file, `--force` overwrites an existing entry, `--client <id>` selects a client and `--print`
emits a snippet without editing the client file (the generic one when no client is detected). A
configuration that is not a JSON object, or whose entry section is malformed, is refused instead of
being overwritten.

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

```sh
noonien setup --dry-run          # preview the detected client's diff
noonien setup                    # write it (backup kept as <path>.bak)
noonien setup --client cursor    # choose the client
noonien setup --print            # print only the JSON snippet
```

- The generated entry runs `npx -y server-noonien` over stdio with
  `NOONIEN_DIR=~/.noonien`; add `NOONIEN_NODE_ID=<unique-name>` for a machine
  that participates in a mesh. On the first v2 start those v1 environment
  values migrate automatically into the versioned JSON settings file
  (`version: 2`, mode `0600`; an environment-only migration has no config
  backup); afterwards the JSON file is the single runtime source and those
  variables are reported as a migration hint.
- Detection uses the first existing client config; `--client <id>` makes the
  choice explicit. A malformed existing JSON file is refused instead of
  overwritten.
- Every snippet below is identical in effect; differences are only the client's
  native configuration shape.

The snippets below are the single copy of the client configurations; the setup table in the code is
checked against this document.

`server-noonien --transport streamable-http` serves the same memory at `http://127.0.0.1:3001/mcp`
(legacy and modern protocol eras; the modern revision is `2026-07-28`) for clients that connect over
Streamable HTTP. Authentication, scopes and tool profiles are described in
[`authentication.md`](authentication.md).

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

Install directly with the [Cursor deeplink](cursor://anysphere.cursor-deeplink/mcp/install?name=memory&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInNlcnZlci1ub29uaWVuIl0sImVudiI6eyJOT09OSUVOX0RJUiI6In4vLm5vb25pZW4ifX0%3D)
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
`code --add-mcp '{"name":"memory","command":"npx","args":["-y","server-noonien"],"env":{"NOONIEN_DIR":"~/.noonien"}}'`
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

Ask the client to read `memory://guide` for the in-band field guide, and try a
drop-in call such as `read_graph` or `open_nodes`. To share the same memory
across machines, keep the same `dir` setting (default `~/.noonien`) for the MCP
server and `nooniend` on that machine, and run one daemon per machine or point
every node at a shared `file`/`s3` area — see
[Getting started](getting-started.md#sharing-one-memory-across-machines).
