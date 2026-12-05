/**
 * Defensive parsing of model output.
 *
 * These models answer the JSON-only instruction correctly most of the time and
 * then, occasionally, wrap it in a ```json fence, or prefix it with "Sure,
 * here is the classification:", or append a sentence of commentary. None of
 * that is worth failing a triage over, and none of it should be handled by
 * guessing at line positions.
 *
 * So: find the first balanced top-level `{...}` in the text and parse that.
 * The scan tracks whether it is inside a JSON string and honours backslash
 * escapes, so a brace inside a title ("spike in {eu-west}") cannot end the
 * object early. If the first candidate does not parse, the next `{` is tried,
 * which covers a model that opens with a fragment before the real object.
 */

/**
 * The first balanced `{...}` in `text` that parses as a JSON object, or null.
 *
 * Only objects: a bare array or scalar is not what any prompt here asks for,
 * and accepting one would mean every caller re-checks the shape.
 */
export const extractJsonObject = (text: string): Record<string, unknown> | null => {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    const end = endOfObject(text, start);
    if (end === -1) continue;
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not JSON after all - fall through to the next `{`.
    }
  }
  return null;
};

/** Index of the `}` that closes the `{` at `start`, or -1 if unbalanced. */
const endOfObject = (text: string, start: number): number => {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;

    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i;
  }
  return -1;
};

/** A non-empty trimmed string at `key`, or null. Whitespace-only counts as absent. */
export const readString = (
  object: Record<string, unknown>,
  key: string
): string | null => {
  const value = object[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
};

/** The strings in an array at `key`. Non-string entries are dropped. */
export const readStringArray = (
  object: Record<string, unknown>,
  key: string
): string[] | null => {
  const value = object[key];
  if (!Array.isArray(value)) return null;
  return value.filter((v): v is string => typeof v === "string");
};

/**
 * Collapse internal whitespace and cut to `max` characters on a word boundary.
 *
 * Used for the incident title, which is a one-line UI element and a SQLite
 * column. This is formatting, not interpretation: nothing closed-set is ever
 * reshaped to fit (see `coerceSeverity`'s absence - a severity outside the
 * bound enum is rejected, never nudged).
 */
export const tidyOneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd();
};
