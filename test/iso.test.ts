// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { isIsoTimestamp, parseIsoTimestamp } from "../src/iso.js"

describe("ISO timestamps", () => {
  it("accepts ISO dates and instants with offsets", () => {
    expect(isIsoTimestamp("2026-01-01T00:00:00.000Z")).toBe(true)
    expect(isIsoTimestamp("2026-01-01")).toBe(true)
    expect(isIsoTimestamp("2026-01-01T02:00:00+02:00")).toBe(true)
    expect(parseIsoTimestamp("2026-01-01T00:00:00Z")).toBe(Date.parse("2026-01-01T00:00:00Z"))
  })

  it("rejects non-ISO strings and impossible calendar dates", () => {
    for (const value of [
      "-1",
      "Jan 1 2026",
      "2026-02-30T00:00:00Z",
      "2026-01-01T00:00:00",
      "2026-13-01T00:00:00Z",
      "2026-01-01T24:00:00Z",
    ]) {
      expect(isIsoTimestamp(value)).toBe(false)
      expect(parseIsoTimestamp(value)).toBeUndefined()
    }
  })
})
