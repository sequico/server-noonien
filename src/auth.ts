// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { timingSafeEqual } from "node:crypto"
import { statSync } from "node:fs"
import {
  type AuthInfo,
  OAuthError,
  OAuthErrorCode,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server"
import { isRecord, sha256Hex } from "./canonical.js"
import { nonEmptyTrimmed } from "./env.js"
import { describe } from "./errors.js"
import { fileStatToken } from "./file-stat.js"
import { isIsoTimestamp } from "./iso.js"
import { resolvePath } from "./paths.js"
import { readSecretFile, resolveConfiguredSecret } from "./secrets.js"
import { effectiveEnv } from "./settings.js"

export type AuthMode = "off" | "bearer"

/** The F7 scope vocabulary. */
export const AUTH_SCOPES = ["memory:read", "memory:write", "memory:admin"] as const

/** One validated bearer token entry (the raw token is never stored). */
export interface BearerEntry {
  readonly id: string
  readonly tokenHash: string
  readonly subject: string
  readonly scopes: readonly string[]
  readonly expiresAt?: string | undefined
}

export interface AuthConfig {
  readonly mode: AuthMode
  readonly verifier?: OAuthTokenVerifier | undefined
  /**
   * Synchronous re-resolution of an open legacy session's grants on configuration
   * reload: the prior token when still valid, otherwise its subject's active tokens.
   */
  readonly refreshSessionAuthSync?: ((previous: AuthInfo) => AuthInfo | undefined) | undefined
  readonly scopesSupported: readonly string[]
}

/** Interpret an AuthInfo from the verified token as the actor subject. */
export function subjectOf(authInfo: AuthInfo): string {
  const extra = authInfo.extra
  if (extra !== undefined && typeof extra["subject"] === "string") {
    return extra["subject"]
  }
  if (extra !== undefined && typeof extra["sub"] === "string") {
    return extra["sub"]
  }
  return authInfo.clientId
}

const NON_EXPIRING_SECONDS = 253_402_300_799 // 9999-12-31T23:59:59Z

function validateScopes(scopes: unknown, source: string): readonly string[] {
  if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string")) {
    throw new Error(`${source}: scopes must be an array of strings`)
  }
  for (const scope of scopes as string[]) {
    if (!(AUTH_SCOPES as readonly string[]).includes(scope)) {
      throw new Error(`${source}: unknown scope ${JSON.stringify(scope)}`)
    }
  }
  return scopes as string[]
}

function validateExpiryValue(value: unknown, source: string): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined
  }
  if (typeof value !== "string" || !isIsoTimestamp(value)) {
    throw new Error(`${source}: expiresAt must be an ISO-8601 timestamp`)
  }
  return value
}

function readBearerFile(path: string): string {
  try {
    return readSecretFile(path, process.env, {
      label: "auth.tokensFile",
      fileMode: "ownerOnly",
    }).toString("utf8")
  } catch (error) {
    if (error instanceof Error && error.message.includes("must be mode 0600")) {
      throw new Error(
        `auth.tokensFile ${path} must be mode 0600 (group/other permissions are refused)`,
      )
    }
    throw new Error(`cannot read auth.tokensFile ${path}: ${describe(error)}`)
  }
}

function parseBearerJson(path: string, raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`auth.tokensFile ${path} is not valid JSON: ${describe(error)}`)
  }
}

function tokenEntryList(path: string, parsed: unknown): unknown[] {
  const list = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed["tokens"])
      ? parsed["tokens"]
      : undefined
  if (list === undefined) {
    throw new Error(`auth.tokensFile ${path} must contain an array of token entries`)
  }
  return list
}

function parseBearerEntry(path: string, value: unknown): BearerEntry {
  if (!isRecord(value)) {
    throw new Error(`auth.tokensFile ${path}: each token entry must be an object`)
  }
  const entry = value
  const id = entry["id"]
  const tokenHash = entry["tokenHash"]
  const subject = entry["subject"]
  if (typeof id !== "string" || id === "") {
    throw new Error(`auth.tokensFile ${path}: id must be a non-empty string`)
  }
  if (typeof tokenHash !== "string" || !/^[0-9a-f]{64}$/i.test(tokenHash)) {
    throw new Error(`auth.tokensFile ${path}: tokenHash must be a SHA-256 hex digest`)
  }
  if (typeof subject !== "string" || subject === "") {
    throw new Error(`auth.tokensFile ${path}: subject must be a non-empty string`)
  }
  const validatedScopes = validateScopes(entry["scopes"], `auth.tokensFile ${path}`)
  const validatedExpiry = validateExpiryValue(entry["expiresAt"], `auth.tokensFile ${path}`)
  return {
    id,
    tokenHash: tokenHash.toLowerCase(),
    subject,
    scopes: validatedScopes,
    ...(validatedExpiry === undefined ? {} : { expiresAt: validatedExpiry }),
  }
}

function parseBearerFile(path: string): BearerEntry[] {
  const raw = readBearerFile(path)
  const parsed = parseBearerJson(path, raw)
  return tokenEntryList(path, parsed).map((value) => parseBearerEntry(path, value))
}

interface BearerSource {
  readonly single?: BearerEntry | undefined
  readonly filePath?: string | undefined
}

function readBearerSource(env: NodeJS.ProcessEnv): BearerSource {
  const file = nonEmptyTrimmed(env["NOONIEN_AUTH_TOKENS_FILE"])
  const filePath = file === undefined ? undefined : resolvePath(file, env)
  if (filePath !== undefined) {
    // Fail at load for a missing, mispermissioned or malformed file; the verifier
    // refreshes it on later requests when its stat fingerprint changes.
    parseBearerFile(filePath)
  }
  const single = resolveConfiguredSecret(env["NOONIEN_AUTH_TOKEN"], env, "auth.token")
  if (single === undefined) {
    return filePath === undefined ? {} : { filePath }
  }
  return {
    filePath,
    single: {
      id: "env-token",
      tokenHash: sha256Hex(single),
      subject: "operator",
      scopes: [...AUTH_SCOPES],
    },
  }
}

function bearerVerifier(source: BearerSource): {
  readonly verifier: OAuthTokenVerifier
  readonly refreshSessionAuthSync: (previous: AuthInfo) => AuthInfo | undefined
} {
  let fileCache:
    | { readonly fingerprint: string; readonly entries: readonly BearerEntry[] }
    | undefined
  const entriesFor = (): readonly BearerEntry[] => {
    if (source.filePath === undefined) {
      return source.single === undefined ? [] : [source.single]
    }
    const info = statSync(source.filePath)
    const fingerprint = fileStatToken(info, true)
    let fileEntries: readonly BearerEntry[]
    if (fileCache?.fingerprint === fingerprint) {
      fileEntries = fileCache.entries
    } else {
      fileEntries = parseBearerFile(source.filePath)
      fileCache = { fingerprint, entries: fileEntries }
    }
    return source.single === undefined ? fileEntries : [...fileEntries, source.single]
  }
  const verifySync = (token: string): AuthInfo => {
    const entries = entriesFor()
    const hash = Buffer.from(sha256Hex(token), "utf8")
    let matched: BearerEntry | undefined
    // Compare every entry rather than stopping early, so timing does not reveal
    // which entry matched or how many entries precede it.
    for (const entry of entries) {
      const expected = Buffer.from(entry.tokenHash, "utf8")
      if (
        expected.length === hash.length &&
        timingSafeEqual(expected, hash) &&
        matched === undefined
      ) {
        matched = entry
      }
    }
    if (matched === undefined) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid bearer token")
    }
    const expiresAtMs = matched.expiresAt === undefined ? undefined : Date.parse(matched.expiresAt)
    if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Token has expired")
    }
    return {
      token,
      clientId: matched.id,
      scopes: [...matched.scopes],
      expiresAt: expiresAtMs === undefined ? NON_EXPIRING_SECONDS : Math.floor(expiresAtMs / 1000),
      extra: {
        subject: matched.subject,
      },
    }
  }
  const authForSubject = (subject: string): AuthInfo | undefined => {
    const now = Date.now()
    const active = entriesFor().filter(
      (entry) =>
        entry.subject === subject &&
        (entry.expiresAt === undefined || Date.parse(entry.expiresAt) > now),
    )
    const first = active[0]
    if (first === undefined) {
      return undefined
    }
    const scopes = AUTH_SCOPES.filter((scope) =>
      active.some((entry) => entry.scopes.includes(scope)),
    )
    return {
      token: "",
      clientId: first.id,
      scopes,
      expiresAt: NON_EXPIRING_SECONDS,
      extra: { subject },
    }
  }
  const refreshSessionAuthSync = (previous: AuthInfo): AuthInfo | undefined => {
    if (previous.token !== "") {
      try {
        const verified = verifySync(previous.token)
        if (subjectOf(verified) === subjectOf(previous)) {
          return verified
        }
      } catch {
        // The previous token rotated or was revoked; fall back to its subject.
      }
    }
    return authForSubject(subjectOf(previous))
  }
  return {
    verifier: {
      async verifyAccessToken(token: string): Promise<AuthInfo> {
        return verifySync(token)
      },
    },
    refreshSessionAuthSync,
  }
}

/** Resolve the HTTP authentication configuration from the environment at startup. */
export function loadAuthConfig(source: NodeJS.ProcessEnv = process.env): AuthConfig {
  const env = effectiveEnv(source)
  const rawMode = nonEmptyTrimmed(env["NOONIEN_AUTH"])?.toLowerCase() ?? "off"
  if (rawMode !== "off" && rawMode !== "bearer") {
    throw new Error(
      `unknown auth.mode ${JSON.stringify(env["NOONIEN_AUTH"])}: expected off or bearer`,
    )
  }
  if (rawMode === "off") {
    return { mode: "off", scopesSupported: [...AUTH_SCOPES] }
  }
  const bearerSource = readBearerSource(env)
  if (bearerSource.single === undefined && bearerSource.filePath === undefined) {
    throw new Error("auth.mode=bearer requires auth.token or auth.tokensFile")
  }
  const bearer = bearerVerifier(bearerSource)
  return {
    mode: "bearer",
    verifier: bearer.verifier,
    refreshSessionAuthSync: bearer.refreshSessionAuthSync,
    scopesSupported: [...AUTH_SCOPES],
  }
}

/** The anonymous AuthInfo for mode off (loopback development). */
export function anonymousAuthInfo(): AuthInfo {
  return {
    token: "",
    clientId: "anonymous",
    scopes: [...AUTH_SCOPES],
    expiresAt: NON_EXPIRING_SECONDS,
    extra: { subject: "anonymous" },
  }
}

/** Default loopback HTTP host/port values. */
export const HTTP_DEFAULT_HOST = "127.0.0.1"
export const HTTP_DEFAULT_PORT = 3001
