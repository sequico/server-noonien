// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

export function evaluateBench(
  results: readonly { readonly name: string; readonly ms: number; readonly thresholdMs?: number }[],
  thresholds?: Readonly<Record<string, number>>,
): { readonly failed: boolean; readonly lines: readonly string[] }
