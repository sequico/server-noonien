// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/** A fresh prototype-free record, safe for arbitrary keys like `__proto__`. */
export function nullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}
