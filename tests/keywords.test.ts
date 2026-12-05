import { describe, it, expect } from "vitest";
import { normalizeKeywords, keywordTokens, MAX_KEYWORDS, isNormalizedKeywords } from "../src/shared/keywords.js";

describe("keywords: one module, so write format and match format cannot drift", () => {
  const REPORT =
    "checkout p99 latency 4s on api.example.com v2.3, connection pool exhausted in eu-west-1, 502 errors climbing";

  it("preserves the terms that actually discriminate", () => {
    const s = normalizeKeywords(["api.example.com", "v2.3", "connection pool", "eu-west-1", "checkout"]);
    expect(keywordTokens(s)).toEqual(["api.example.com", "v2.3", "connection-pool", "eu-west-1", "checkout"]);
  });

  it("round-trips: every stored string tokenizes back to itself", () => {
    for (const input of [REPORT, "connection pool exhausted", "eu-west-1 502"]) {
      const stored = normalizeKeywords(input);
      expect(keywordTokens(stored).join(" ")).toBe(stored);
      expect(isNormalizedKeywords(stored)).toBe(true);
    }
    // Nothing usable survives, and that is not a storable value.
    expect(normalizeKeywords("a an the error")).toBe("");
    expect(isNormalizedKeywords("")).toBe(false);
  });

  it("drops stop words and short tokens, and caps", () => {
    expect(normalizeKeywords("the error is in a pod")).toBe("pod");
    const many = Array.from({ length: 30 }, (_, i) => `term-${i}`);
    expect(keywordTokens(normalizeKeywords(many)).length).toBe(MAX_KEYWORDS);
  });

  it("splits a flattened sentence but hyphenates a compound", () => {
    expect(normalizeKeywords(["connection pool"])).toBe("connection-pool");
    expect(normalizeKeywords(["database replica lag spiked"])).toBe("database replica lag spiked");
  });
});
