// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/** Value of an own property, including prototype-named keys such as `__proto__`. */
export function ownValue<T = unknown>(record: unknown, key: string): T | undefined {
  if (typeof record !== "object" || record === null) {
    return undefined
  }
  return Object.getOwnPropertyDescriptor(record, key)?.value as T | undefined
}
