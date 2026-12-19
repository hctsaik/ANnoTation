import { describe, expect, it } from "vitest";
import { filterConfidenceItems, summarizeConfidence, type ConfidenceOptions } from "./confidenceFilter";

const base: ConfidenceOptions = { mode: "all", threshold: 50, percentile: 20, sortLowest: false };

describe("object confidence filtering", () => {
  it("distinguishes valid zero and polygon scores from missing and invalid scores", () => {
    const item = { shapes: [
      { score: 0 }, { score: 0.8, shape_type: "polygon" }, { score: null }, {},
      { score: -0.01 }, { score: 1.01 }, { score: NaN }, { score: "0.1" },
    ] };
    expect(summarizeConfidence(item, 50)).toEqual({ minimum: 0, scoredObjects: 2, unscoredObjects: 6, lowObjects: 1, rangeObjects: 0, rangeMinimum: null });
    expect(summarizeConfidence({ shapes: [] }, 50)).toEqual({ minimum: null, scoredObjects: 0, unscoredObjects: 0, lowObjects: 0, rangeObjects: 0, rangeMinimum: null });
    expect(summarizeConfidence({ shapes: [{ score: 0.5 }] }, 50).lowObjects).toBe(0);
  });

  it("filters on any scored object while keeping images without any score separate", () => {
    const items = [
      { name: "mixed", shapes: [{ score: 0.95 }, { score: 0.35 }, {}] },
      { name: "zero", shapes: [{ score: 0 }] },
      { name: "equal", shapes: [{ score: 0.5 }] },
      { name: "manual", shapes: [{}] },
      { name: "blank", shapes: [] },
      // A maximum is not enough to infer the minimum; zero is a legacy sentinel.
      { name: "unknown", max_conf: 0.1 },
    ];
    const filtered = filterConfidenceItems(items, { ...base, mode: "threshold" });
    expect(filtered.items.map((item) => item.name)).toEqual(["mixed", "zero"]);
    expect([filtered.matchingCount, filtered.scoredCount, filtered.unscoredCount]).toEqual([2, 3, 3]);
    expect(filterConfidenceItems(items, { ...base, mode: "unscored" }).items.map((item) => item.name))
      .toEqual(["manual", "blank", "unknown"]);
  });

  it("ranks by the lowest object score, includes cutoff ties and excludes unscored images", () => {
    const items = [
      { name: "a", shapes: [{ score: 0.95 }, { score: 0.4 }] },
      { name: "b", shapes: [{ score: 0.1 }] },
      { name: "missing", shapes: [{}] },
      { name: "c", shapes: [{ score: 0.1 }] },
      { name: "d", shapes: [{ score: 0.8 }] },
      { name: "e", shapes: [{ score: 0.6 }] },
    ];
    const result = filterConfidenceItems(items, { ...base, mode: "percentile", percentile: 20, sortLowest: true });
    expect(result.items.map((item) => item.name)).toEqual(["b", "c"]);
    expect(result.cutoff).toBe(0.1);
    expect([result.matchingCount, result.scoredCount, result.unscoredCount]).toEqual([2, 5, 1]);
    expect(items.map((item) => item.name)).toEqual(["a", "b", "missing", "c", "d", "e"]);
    expect(filterConfidenceItems(items, { ...base, mode: "percentile", percentile: 0 }).items).toEqual([]);
    expect(filterConfidenceItems(items, { ...base, mode: "percentile", percentile: 100 }).matchingCount).toBe(5);
  });

  it("sorts valid scores first, keeps equal scores stable, and handles an empty scope", () => {
    const items = [
      { name: "unknown", shapes: [] }, { name: "one", shapes: [{ score: 1 }] },
      { name: "zero", shapes: [{ score: 0 }] }, { name: "equal-zero", shapes: [{ score: 0 }] },
    ];
    expect(filterConfidenceItems(items, { ...base, sortLowest: true }).items.map((item) => item.name))
      .toEqual(["zero", "equal-zero", "one", "unknown"]);
    expect(filterConfidenceItems([], { ...base, mode: "percentile" }))
      .toEqual({ items: [], scoredCount: 0, unscoredCount: 0, matchingCount: 0, cutoff: null });
  });

  it("matches any scored shape inside an inclusive range, ignoring unrelated lower scores", () => {
    const items = [
      { name: "mixed", shapes: [{ score: 0.2 }, { score: 0.55 }, { score: null }] },
      { name: "inside", shapes: [{ score: 0.45, shape_type: "polygon" }] },
      { name: "bounds", shapes: [{ score: 0.4 }, { score: 0.6 }, {}] },
      { name: "outside", shapes: [{ score: 0.39 }, { score: 0.61 }] },
      { name: "unscored", shapes: [{ score: null }] },
    ];
    const options: ConfidenceOptions = { ...base, mode: "range", rangeMin: 40, rangeMax: 60, sortLowest: true };
    const result = filterConfidenceItems(items, options);
    expect(result.items.map((item) => item.name)).toEqual(["bounds", "inside", "mixed"]);
    expect([result.matchingCount, result.scoredCount, result.unscoredCount]).toEqual([3, 4, 1]);
    expect(summarizeConfidence(items[0], 50, 40, 60)).toMatchObject({ minimum: 0.2, rangeMinimum: 0.55, rangeObjects: 1, unscoredObjects: 1 });
    expect(summarizeConfidence(items[2], 50, 40, 60)).toMatchObject({ rangeMinimum: 0.4, rangeObjects: 2 });
  });

  it("handles zero, 100, exact and decimal boundaries and rejects invalid ranges", () => {
    const items = [
      { name: "zero", shapes: [{ score: 0 }] },
      { name: "decimal", shapes: [{ score: 0.291 }] },
      { name: "full", shapes: [{ score: 1 }] },
    ];
    expect(filterConfidenceItems(items, { ...base, mode: "range", rangeMin: 0, rangeMax: 100 }).matchingCount).toBe(3);
    expect(filterConfidenceItems(items, { ...base, mode: "range", rangeMin: 0, rangeMax: 0 }).items.map((item) => item.name)).toEqual(["zero"]);
    expect(filterConfidenceItems(items, { ...base, mode: "range", rangeMin: 100, rangeMax: 100 }).items.map((item) => item.name)).toEqual(["full"]);
    expect(filterConfidenceItems(items, { ...base, mode: "range", rangeMin: 29.1, rangeMax: 29.1 }).items.map((item) => item.name)).toEqual(["decimal"]);
    for (const [rangeMin, rangeMax] of [[60, 40], [-1, 60], [40, 101], [NaN, 60], [40, Infinity]]) {
      expect(filterConfidenceItems(items, { ...base, mode: "range", rangeMin, rangeMax }).items).toEqual([]);
    }
  });
});
