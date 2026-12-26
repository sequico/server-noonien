// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2})))?$/

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
    return leap ? 29 : 28
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

function hasValidCalendarDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
}

function hasValidOffset(match: RegExpExecArray): boolean {
  if (match[9] === undefined) {
    return true
  }
  const offsetHour = Number(match[9])
  const offsetMinute = Number(match[10])
  return offsetHour <= 23 && offsetMinute <= 59
}

function hasValidTime(match: RegExpExecArray): boolean {
  if (match[4] === undefined) {
    return true
  }
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  if (hour > 23 || minute > 59 || second > 59) {
    return false
  }
  return hasValidOffset(match)
}

/**
 * Parse an ISO-8601 date or instant to epoch milliseconds, or `undefined` when
 * the value is not one. A time part requires a `Z` or numeric offset because an
 * instant cannot be local; calendar fields are checked so impossible dates do
 * not roll over.
 */
export function parseIsoTimestamp(value: string): number | undefined {
  const match = ISO_TIMESTAMP.exec(value)
  if (match === null) {
    return undefined
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (!hasValidCalendarDate(year, month, day) || !hasValidTime(match)) {
    return undefined
  }
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : parsed
}

/** Whether `value` is an ISO-8601 date or instant with a real calendar date. */
export function isIsoTimestamp(value: string): boolean {
  return parseIsoTimestamp(value) !== undefined
}
