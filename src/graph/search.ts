// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { Entity } from "./types.js"

/** A language-neutral search analyzer used for queries, never for stored strings. */
export class SearchAnalyzer {
  /** Analyze a text into normalized search tokens, without touching the stored text. */
  analyze(text: string): string[] {
    const tokens: string[] = []
    const lower = text.toLowerCase()
    const pattern =
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}]+/gu
    for (const match of lower.matchAll(pattern)) {
      const run = match[0]
      if (run === undefined || run === "") {
        continue
      }
      if (isCjk(run)) {
        const chars = [...run]
        for (let index = 0; index < chars.length; index += 1) {
          tokens.push(chars[index] as string)
          if (index + 1 < chars.length) {
            tokens.push(`${chars[index]}${chars[index + 1]}`)
          }
        }
        continue
      }
      tokens.push(stripAccents(run))
    }
    return tokens
  }
}

function isCjk(text: string): boolean {
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)
}

function stripAccents(word: string): string {
  return word.normalize("NFD").replace(/\p{M}+/gu, "")
}

/** One field's contribution to a BM25 score. */
export interface Bm25Breakdown {
  readonly bm25: number
}

const K1 = 1.2
const B = 0.5
const NAME_WEIGHT = 10
const TYPE_WEIGHT = 4
const OBSERVATION_WEIGHT = 1.5

interface IndexedDocument {
  readonly entity: Entity
  readonly nameTokens: readonly string[]
  readonly typeTokens: readonly string[]
  readonly observationTokens: readonly (readonly string[])[]
  readonly length: number
}

/** A pre-tokenised BM25 index over one graph view, reusable across queries. */
export interface Bm25Index {
  readonly analyzer: SearchAnalyzer
  readonly docs: readonly IndexedDocument[]
  readonly averages: FieldAverages
}

/** Build the tokenised index once for a graph version; queries only score it. */
export function buildBm25Index(entities: readonly Entity[]): Bm25Index {
  const analyzer = new SearchAnalyzer()
  const docs: IndexedDocument[] = entities.map((entity) => {
    const nameTokens = analyzer.analyze(entity.name)
    const typeTokens = analyzer.analyze(entity.entityType)
    const observationTokens = entity.observations.map((content) => analyzer.analyze(content))
    return {
      entity,
      nameTokens,
      typeTokens,
      observationTokens,
      length:
        nameTokens.length +
        typeTokens.length +
        observationTokens.reduce((total, tokens) => total + tokens.length, 0),
    }
  })
  const average = (values: readonly number[]): number =>
    values.length === 0 ? 1 : values.reduce((total, value) => total + value, 0) / values.length || 1
  const averages: FieldAverages = {
    name: average(docs.map((doc) => doc.nameTokens.length)),
    type: average(docs.map((doc) => doc.typeTokens.length)),
    observations: average(
      docs.map((doc) => doc.observationTokens.reduce((total, tokens) => total + tokens.length, 0)),
    ),
  }
  return { analyzer, docs, averages }
}

/**
 * Score entities against a prebuilt BM25 index. Every query token must match a
 * token of the entity (exact or word-prefix); deterministic ties are broken by
 * the caller.
 */
export function bm25ScoresFromIndex(index: Bm25Index, query: string): Map<string, number> {
  const queryTokens = index.analyzer.analyze(query)
  const scored = new Map<string, number>()
  if (queryTokens.length === 0) {
    return scored
  }
  // Document frequency per query token is computed once per query, not per document.
  const tokenStats = queryTokens.map((term) => {
    let matchingDocs = 0
    for (const candidate of index.docs) {
      if (fieldFrequency(candidate, term) > 0) {
        matchingDocs += 1
      }
    }
    return matchingDocs
  })
  for (const doc of index.docs) {
    let score = 0
    let matchedAll = true
    for (const [tokenIndex, term] of queryTokens.entries()) {
      const matchingDocs = tokenStats[tokenIndex] ?? 0
      if (matchingDocs === 0) {
        matchedAll = false
        break
      }
      const idf = Math.log(1 + (index.docs.length - matchingDocs + 0.5) / (matchingDocs + 0.5))
      const frequency = weightedFrequency(doc, term, index.averages)
      if (frequency === 0) {
        matchedAll = false
        break
      }
      score += idf * ((frequency * (K1 + 1)) / (frequency + K1))
    }
    if (matchedAll) {
      scored.set(doc.entity.name, score)
    }
  }
  return scored
}

/**
 * Score entities with BM25 over name, type and observations, with field weights
 * and document-length normalisation. Every query token must match a token of the
 * entity (exact or word-prefix); deterministic ties are broken by the caller.
 */
export function bm25Scores(query: string, entities: readonly Entity[]): Map<string, number> {
  return bm25ScoresFromIndex(buildBm25Index(entities), query)
}

function countMatches(tokens: readonly string[], term: string): number {
  let count = 0
  for (const token of tokens) {
    if (token === term || token.startsWith(term)) {
      count += 1
    }
  }
  return count
}

function fieldFrequency(doc: IndexedDocument, term: string): number {
  let frequency = countMatches(doc.nameTokens, term) + countMatches(doc.typeTokens, term)
  for (const tokens of doc.observationTokens) {
    frequency += countMatches(tokens, term)
  }
  return frequency
}

interface FieldAverages {
  readonly name: number
  readonly type: number
  readonly observations: number
}

function weightedFrequency(doc: IndexedDocument, term: string, averages: FieldAverages): number {
  const nameLength = doc.nameTokens.length
  const typeLength = doc.typeTokens.length
  const observationLength = doc.observationTokens.reduce(
    (total, tokens) => total + tokens.length,
    0,
  )
  const nameFrequency = countMatches(doc.nameTokens, term)
  const typeFrequency = countMatches(doc.typeTokens, term)
  let observationFrequency = 0
  for (const tokens of doc.observationTokens) {
    observationFrequency += countMatches(tokens, term)
  }
  const nameNorm = 1 - B + B * (nameLength / averages.name)
  const typeNorm = 1 - B + B * (typeLength / averages.type)
  const observationNorm = 1 - B + B * (observationLength / averages.observations)
  return (
    (nameFrequency * NAME_WEIGHT) / nameNorm +
    (typeFrequency * TYPE_WEIGHT) / typeNorm +
    (observationFrequency * OBSERVATION_WEIGHT) / observationNorm
  )
}

/** Minimum trigram similarity for the bounded fuzzy fallback. */
export const FUZZY_THRESHOLD = 0.6

/** How many token comparisons one fuzzy fallback may spend. */
const FUZZY_COMPARISON_BUDGET = 200_000

const FUZZY_TOKEN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}]+/gu

function tokenTrigrams(token: string): Set<string> {
  const chars = [...`^${token}$`]
  const grams = new Set<string>()
  if (chars.length <= 3) {
    grams.add(chars.join(""))
    return grams
  }
  for (let index = 0; index <= chars.length - 3; index += 1) {
    grams.add(chars.slice(index, index + 3).join(""))
  }
  return grams
}

/** Dice overlap of two tokens' boundary-marked character trigrams, in 0..1. */
export function fuzzyTokenSimilarity(left: string, right: string): number {
  if (left === right) {
    return 1
  }
  if (left.length < 3 || right.length < 3) {
    return left.startsWith(right) || right.startsWith(left) ? 0.5 : 0
  }
  const a = tokenTrigrams(left)
  const b = tokenTrigrams(right)
  if (a.size === 0 || b.size === 0) {
    return 0
  }
  let shared = 0
  for (const gram of a) {
    if (b.has(gram)) {
      shared += 1
    }
  }
  return (2 * shared) / (a.size + b.size)
}

function tokenMatches(token: string, term: string, fuzzy: boolean): boolean {
  if (token === term || token.startsWith(term)) {
    return true
  }
  return fuzzy && fuzzyTokenSimilarity(token, term) >= FUZZY_THRESHOLD
}

/** True when one observation contains a token matching any query term. */
export function observationMatches(
  queryTokens: readonly string[],
  content: string,
  analyzer: SearchAnalyzer,
  fuzzy = false,
): boolean {
  if (queryTokens.length === 0) {
    return true
  }
  const tokens = analyzer.analyze(content)
  return queryTokens.some((term) => tokens.some((token) => tokenMatches(token, term, fuzzy)))
}

/** A short excerpt around the first matching word of one observation. */
export function observationSnippet(
  queryTokens: readonly string[],
  content: string,
  analyzer: SearchAnalyzer,
  maxLength = 160,
  fuzzy = false,
): string {
  if (content.length <= maxLength || queryTokens.length === 0) {
    return content.length <= maxLength ? content : `${content.slice(0, maxLength)}…`
  }
  let matchStart = -1
  let matchEnd = -1
  for (const match of content.matchAll(FUZZY_TOKEN)) {
    const run = match[0]
    if (run === undefined || run === "") {
      continue
    }
    const tokens = analyzer.analyze(run)
    if (tokens.some((token) => queryTokens.some((term) => tokenMatches(token, term, fuzzy)))) {
      matchStart = match.index ?? 0
      matchEnd = matchStart + run.length
      break
    }
  }
  if (matchStart < 0) {
    return `${content.slice(0, maxLength)}…`
  }
  const clipped = Math.min(maxLength, content.length)
  const half = Math.max(0, Math.floor((clipped - (matchEnd - matchStart)) / 2))
  let start = Math.max(0, matchStart - half)
  let end = Math.min(content.length, start + clipped)
  if (end - start < clipped) {
    start = Math.max(0, end - clipped)
    end = Math.min(content.length, start + clipped)
  }
  return `${start > 0 ? "…" : ""}${content.slice(start, end)}${end < content.length ? "…" : ""}`
}

interface FuzzyBudget {
  comparisons: number
  truncated: boolean
  readonly similarity: (left: string, right: string) => number
}

function createFuzzyBudget(): FuzzyBudget {
  const cache = new Map<string, number>()
  return {
    comparisons: 0,
    truncated: false,
    similarity(left, right) {
      const key = left <= right ? `${left}\u0000${right}` : `${right}\u0000${left}`
      const current = cache.get(key)
      if (current !== undefined) {
        return current
      }
      const value = fuzzyTokenSimilarity(left, right)
      cache.set(key, value)
      return value
    },
  }
}

function bestFuzzySimilarity(tokens: readonly string[], term: string, budget: FuzzyBudget): number {
  let best = 0
  for (const token of tokens) {
    if (budget.comparisons >= FUZZY_COMPARISON_BUDGET) {
      budget.truncated = true
      return best
    }
    budget.comparisons += 1
    const value = token === term || token.startsWith(term) ? 1 : budget.similarity(token, term)
    if (value > best) {
      best = value
    }
  }
  return best
}

function fuzzyFieldScore(name: number, type: number, observations: number): number {
  return (
    (name >= FUZZY_THRESHOLD ? name * NAME_WEIGHT : 0) +
    (type >= FUZZY_THRESHOLD ? type * TYPE_WEIGHT : 0) +
    (observations >= FUZZY_THRESHOLD ? observations * OBSERVATION_WEIGHT : 0)
  )
}

function fuzzyDocScore(
  doc: IndexedDocument,
  queryTokens: readonly string[],
  budget: FuzzyBudget,
): number | undefined {
  let score = 0
  for (const term of queryTokens) {
    const name = bestFuzzySimilarity(doc.nameTokens, term, budget)
    const type = bestFuzzySimilarity(doc.typeTokens, term, budget)
    let observations = 0
    for (const tokens of doc.observationTokens) {
      observations = Math.max(observations, bestFuzzySimilarity(tokens, term, budget))
    }
    const weighted = fuzzyFieldScore(name, type, observations)
    if (weighted <= 0) {
      return undefined
    }
    score += weighted
  }
  return score
}

/**
 * Bounded trigram fallback used only when BM25 finds no eligible entity: every
 * query token must match some token of the entity with trigram similarity at or
 * above the threshold. Language-neutral and capped by a comparison budget.
 */
export function fuzzyScoresFromIndex(
  index: Bm25Index,
  query: string,
): { readonly scores: Map<string, number>; readonly truncated: boolean } {
  const queryTokens = index.analyzer.analyze(query)
  const scores = new Map<string, number>()
  if (queryTokens.length === 0) {
    return { scores, truncated: false }
  }
  const budget = createFuzzyBudget()
  for (const doc of index.docs) {
    if (budget.comparisons >= FUZZY_COMPARISON_BUDGET) {
      budget.truncated = true
      break
    }
    const score = fuzzyDocScore(doc, queryTokens, budget)
    if (score !== undefined) {
      scores.set(doc.entity.name, score)
    }
  }
  return { scores, truncated: budget.truncated }
}

/** A word, in any script: the unit a query term is matched against. */
const WORD = /[\p{L}\p{N}]+/gu

/**
 * The terms of a query: lowercased words, so `"port redis"` becomes two and does
 * not have to appear as one string anywhere.
 */
export function terms(query: string): string[] {
  return words(query)
}

/** The lowercased words of a text, the unit both search and duplicate detection compare. */
export function words(text: string): string[] {
  return text.toLowerCase().match(WORD) ?? []
}

/** The position of the first word `term` prefixes, preferring an exact match. */
function position(all: readonly string[], term: string): number {
  let first = -1
  for (const [index, word] of all.entries()) {
    if (word === term) {
      return index
    }
    if (first < 0 && word.startsWith(term)) {
      first = index
    }
  }
  return first
}

// Field weights are far apart so a better field always outranks a better position; the
// position only breaks ties inside one field, which is what it is for. Each position bonus
// therefore stops one point above the next field's maximum, never at it: a name prefix at
// any word still beats an exact type match, and a type prefix still beats an observation.
const NAME_EXACT = 400
const NAME_PREFIX = 300
const TYPE = 200
const OBSERVATION = 100

/**
 * How well one entity answers a query, or `undefined` when it does not answer it at
 * all. Every term must match, a term matches the beginning of a word, and a hit in
 * the name weighs more than a hit in the type, which weighs more than a hit in an
 * observation; inside a field the earliest word wins.
 */
export function scoreEntity(entity: Entity, queryTerms: readonly string[]): number | undefined {
  if (queryTerms.length === 0) {
    return 0
  }
  const nameWords = words(entity.name)
  const typeWords = words(entity.entityType)
  const observationWords = entity.observations.flatMap(words)
  let total = 0
  for (const term of queryTerms) {
    const inName = position(nameWords, term)
    if (inName >= 0) {
      total +=
        nameWords[inName] === term
          ? NAME_EXACT
          : NAME_PREFIX - Math.min(inName, NAME_PREFIX - TYPE - 1)
      continue
    }
    const inType = position(typeWords, term)
    if (inType >= 0) {
      total += TYPE - Math.min(inType, TYPE - OBSERVATION - 1)
      continue
    }
    const inObservation = position(observationWords, term)
    if (inObservation >= 0) {
      total += OBSERVATION - Math.min(inObservation, OBSERVATION - 1)
      continue
    }
    return undefined
  }
  return total
}
