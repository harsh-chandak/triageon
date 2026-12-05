/**
 * Recall keywords: the one place text or a model's term list becomes the string
 * `incident_memories.keywords` holds, and the one tokenizer used to match
 * against it.
 *
 * This module exists because it was originally two. The memory layer and the
 * model layer each grew their own keyword handling, each internally consistent
 * and each with a green test suite, and they disagreed: one capped at 8 terms
 * and split on every character outside [a-z0-9-], the other capped at 10 and
 * deliberately kept dots. So a memory stored as "api.example.com" was matched
 * against the tokens "api", "example", "com" and never matched at all. Recall
 * quietly got worse and nothing failed.
 *
 * Writing a keyword and matching a keyword are the same decision, so they live
 * in one module at one layer. Neither src/memory nor src/llm may define its own
 * cap, tokenizer or normaliser.
 */

/**
 * Terms are kept in order of significance, most distinctive first, and the tail
 * is dropped at this cap. Ten rather than eight only because the stop list
 * below already removes the terms that would have made the extra slots noise.
 */
export const MAX_KEYWORDS = 10;

/** Below this length a token cannot discriminate between two incidents... */
const MIN_TOKEN_LENGTH = 3;

/**
 * ...unless it carries a digit. "s3", "p1", "k8" and "v2" are two characters
 * and highly specific, which is the opposite of the problem MIN_TOKEN_LENGTH
 * exists to solve.
 */
const SHORT_BUT_SPECIFIC = /^(?=.*\d).{2,}$/;

/**
 * Tokens at least this long get their plural folded away.
 *
 * Six, not five: at five this turned "redis" into "redi", which showed up in a
 * live correlation note reading "shared keywords: redi, timeout". It still
 * matched - both sides stem identically - but a keyword a human cannot
 * recognise is a keyword they cannot check the agent's reasoning against.
 */
const MIN_STEM_LENGTH = 6;

/**
 * Words that appear in a majority of incident reports. Recall is a LIKE match,
 * so one of these in a memory's keyword string makes that memory match nearly
 * every future incident - which is the same as having no memory at all.
 */
const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "about", "after", "all", "also", "an", "and", "any", "are", "around", "as", "at",
  "back", "be", "been", "being", "but", "by",
  "can", "cannot", "could",
  "did", "do", "does", "doing", "down", "due", "during",
  "each", "error", "errors", "even", "every",
  "failed", "failing", "failure", "failures", "for", "from",
  "get", "getting", "going", "got",
  "had", "has", "have", "having", "here", "how", "however",
  "if", "in", "incident", "into", "is", "issue", "issues", "it", "its",
  "just",
  "like", "look", "looking", "looks", "lot",
  "may", "might", "more", "most", "much", "must",
  "need", "new", "no", "not", "now",
  "of", "off", "on", "one", "only", "or", "other", "our", "out", "over",
  "problem", "problems",
  "really", "right",
  "same", "see", "seeing", "seems", "set", "should", "since", "so", "some", "started",
  "still", "such",
  "than", "that", "the", "their", "them", "then", "there", "these", "they", "this",
  "those", "through", "time", "to", "too",
  "under", "up", "us", "use", "used",
  "very",
  "was", "we", "well", "were", "what", "when", "where", "which", "while", "who",
  "why", "will", "with", "would",
  "yet", "you", "your",

  // Operational filler. These read as meaningful in an incident report and are
  // the worst offenders in practice: almost every report says "production" and
  // "urgent", so a memory keyed on either matches everything.
  "affected", "affecting", "alarm", "alarms", "alert", "alerts", "asap",
  "broken", "critical", "customer", "customers", "impact", "impacted",
  "major", "minor", "outage", "page", "paging", "prod", "production",
  "severe", "severity", "staging", "urgent", "user", "users",

  // Conversational chatter. An incident is reported by a person typing to other
  // people, and the greeting and hedging carry none of the incident.
  "anybody", "anyone", "folks", "fyi", "guys", "heads", "hey", "hi", "hello",
  "maybe", "please", "quick", "someone", "sorry", "team", "thanks", "think",
  "thought", "thoughts", "update", "updates", "yeah", "yep"
]);

/**
 * One token, cleaned.
 *
 * Dots and hyphens survive deliberately: the terms that actually distinguish
 * one incident from another look like `connection-pool`, `eu-west-1`,
 * `api.example.com` and `v2.3`. Splitting those is what broke recall when this
 * logic lived in two places. Inner spaces and underscores fold to a hyphen so a
 * compound term stays one token in a space-separated string.
 */
export const cleanToken = (raw: string): string =>
  raw
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9.-]/g, "")
    .replace(/^[.-]+/, "")
    .replace(/[.-]+$/, "");

/**
 * Fold a trailing plural so a memory stored as "timeouts" is recalled by a
 * report saying "timeout".
 *
 * Only for longer tokens, and only when the character before the final "s" is
 * not itself "s" or "e". Without that guard this mangles the names that matter
 * most: "postgres" would become "postgre" and "loss" would become "los",
 * neither of which matches anything a human wrote.
 */
const stemPlural = (token: string): string => {
  if (token.length < MIN_STEM_LENGTH || !token.endsWith("s")) return token;
  const penultimate = token[token.length - 2];
  if (penultimate === "s" || penultimate === "e") return token;
  return token.slice(0, -1);
};

const usable = (token: string): boolean =>
  !STOP_WORDS.has(token) &&
  (token.length >= MIN_TOKEN_LENGTH || SHORT_BUT_SPECIFIC.test(token));

/**
 * Split one entry of a TERM LIST into terms.
 *
 * A model asked for an array sometimes returns one long string instead, and
 * that is still useful, so an entry is split on commas and semicolons first.
 * What remains is judged by word count: one or two words is a compound term and
 * is hyphenated ("connection pool" -> "connection-pool"), three or more is a
 * list the model flattened into a sentence and is split into separate terms.
 * Hyphenating a whole sentence would produce one term that matches nothing.
 */
const listEntryToTerms = (entry: string): string[] =>
  entry
    .split(/[,;]+/)
    .flatMap((part) => {
      const words = part.trim().split(/\s+/).filter(Boolean);
      if (words.length === 0) return [];
      if (words.length <= 2) {
        const compound = cleanToken(words.join(" "));
        return compound ? [compound] : [];
      }
      return words.map(cleanToken);
    })
    .filter(Boolean);

/**
 * Split PROSE into terms: always word by word.
 *
 * This is the difference between the two inputs, and getting it wrong is
 * visible immediately. A model's array entry of two words is a compound the
 * model chose to put together. Two adjacent words in a sentence are not:
 * folding them gave "Hey team, I think..." the term "hey-team", which matches
 * nothing and crowds out a real one.
 */
const proseToTerms = (text: string): string[] =>
  text
    .split(/[^\p{L}\p{N}.-]+/u)
    .map(cleanToken)
    .filter(Boolean);

const dedupeCap = (terms: readonly string[]): string[] => {
  const out: string[] = [];
  for (const raw of terms) {
    // Stop-word check happens on the unstemmed token, so "issues" is still
    // recognised as filler before "issue" would be.
    if (STOP_WORDS.has(raw)) continue;
    const t = stemPlural(raw);
    if (!usable(t) || out.includes(t)) continue;
    out.push(t);
    if (out.length === MAX_KEYWORDS) break;
  }
  return out;
};

/**
 * Turn text, or whatever a model produced, into the bound keywords string:
 * lowercase, space-separated, at most MAX_KEYWORDS terms, order preserved.
 *
 * Returns "" when nothing usable survives. Callers that must not store an empty
 * keywords column check for that themselves - this function does not throw,
 * because it is also used on the matching side where empty is a legitimate
 * "nothing to match on".
 */
export const normalizeKeywords = (input: string | readonly string[]): string =>
  dedupeCap(
    typeof input === "string"
      ? proseToTerms(input)
      : input.flatMap((entry) => listEntryToTerms(String(entry)))
  ).join(" ");

/** Deterministic, local extraction straight from report text - no model call. */
export const extractKeywords = (text: string): string => normalizeKeywords(text);

/**
 * True when `s` is a valid stored keywords value: non-empty, and already
 * exactly what normalizeKeywords would produce.
 *
 * Empty is deliberately NOT valid. A memory with no keywords can never be
 * recalled, so storing one is a silent dead row - the write side must fail
 * instead. The matching side does not use this check, because there "nothing
 * to match on" is a legitimate state.
 */
export const isNormalizedKeywords = (s: string): boolean =>
  s.length > 0 && normalizeKeywords(s) === s;

/**
 * The tokens to match on, from either a stored keywords string or raw report
 * text. Defined as normalise-then-split rather than a tokenizer of its own,
 * which is what guarantees the property that matters: a string produced by
 * normalizeKeywords tokenizes back to exactly itself, so the write format and
 * the match format can never drift apart again.
 */
export const keywordTokens = (input: string | readonly string[]): string[] =>
  normalizeKeywords(input).split(" ").filter(Boolean);
