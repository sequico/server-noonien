// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { AsyncLocalStorage } from "node:async_hooks"
import { hostname, userInfo } from "node:os"

/** F16's operation actor envelope field; advisory unless proven by auth. */
export interface OperationActor {
  readonly kind: "http" | "stdio" | "cli"
  readonly subject?: string | undefined
  readonly client?: { readonly name: string; readonly version: string } | undefined
  readonly transport?: string | undefined
  /** True for self-declared stdio clientInfo (advisory, never authenticated). */
  readonly advisory?: boolean | undefined
}

/** Authoring context carried through a request into ShardLog.stamp. */
export interface AuthoringContext {
  readonly actor?: OperationActor
  readonly session?: string
  /** F19 cooperative cancellation: a commit aborts before writing if already aborted. */
  readonly signal?: AbortSignal
  /** F10: route warnings raised during an MCP request to that request's log channel. */
  readonly notice?: (level: "warning" | "error", message: string) => boolean
  /** Internal: exposes a staged transaction only to the write turn that authored it. */
  readonly stagedWrite?: { readonly log: object; readonly id: string }
  /** Internal: this MCP call is a dry-run, so side effects and notifications stay silent. */
  readonly dryRun?: boolean
  /** Internal: mutation notifications collected until the enclosing write commits. */
  readonly deferredNotifications?: unknown[]
  /** Internal: cleanup actions run when the enclosing write fails or is a dry-run. */
  readonly rollbackActions?: (() => Promise<void> | void)[]
}

const storage = new AsyncLocalStorage<AuthoringContext>()

export function currentAuthoringContext(): AuthoringContext | undefined {
  return storage.getStore()
}

export function withAuthoringContext<T>(context: AuthoringContext, task: () => T): T {
  return storage.run(context, task)
}

/** The CLI actor: OS user and host, immutable on every CLI-authored operation. */
export function cliActor(): OperationActor {
  let user = "unknown"
  try {
    user = userInfo().username
  } catch {
    // unknown user is still a valid actor label
  }
  return { kind: "cli", subject: user, transport: hostname() }
}

/** The stdio actor: advisory clientInfo, never authenticated. */
export function stdioActor(clientInfo?: {
  readonly name?: unknown
  readonly version?: unknown
}): OperationActor {
  if (
    clientInfo !== undefined &&
    typeof clientInfo.name === "string" &&
    typeof clientInfo.version === "string"
  ) {
    return {
      kind: "stdio",
      client: { name: clientInfo.name, version: clientInfo.version },
      transport: "stdio",
      advisory: true,
    }
  }
  return { kind: "stdio", transport: "stdio", advisory: true }
}

/** The HTTP actor from the authenticated subject (proven). */
export function httpActor(
  subject: string,
  client?: { name: string; version: string },
): OperationActor {
  return {
    kind: "http",
    subject,
    ...(client === undefined ? {} : { client }),
    transport: "streamable-http",
  }
}
