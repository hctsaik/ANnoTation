/** Filter and rank images by their object-level prediction scores. */
export type ConfidenceMode = "all" | "percentile" | "threshold" | "unscored" | "range";

export type ConfidenceOptions = {
  mode: ConfidenceMode;
  /** Object score cutoff, expressed as a percentage (0–100). */
  threshold: number;
  /** Proportion of scored images to include (0–100), including cutoff ties. */
  percentile: number;
  sortLowest: boolean;
  /** Inclusive object-score range as percentages. Older preferences default to 40–60. */
  rangeMin?: number;
  rangeMax?: number;
};

export type ConfidenceItem = {
  shapes?: readonly { score?: unknown; label?: string }[] | null;
};

export type ConfidenceSummary = {
  /** Lowest valid object score in its original 0–1 scale. */
  minimum: number | null;
  scoredObjects: number;
  unscoredObjects: number;
  lowObjects: number;
  /** Number of objects in the inclusive range. */
  rangeObjects: number;
  /** Lowest score within the range, in the original 0–1 scale. */
  rangeMinimum: number | null;
};

export type ConfidenceResults<T> = {
  items: T[];
  scoredCount: number;
  unscoredCount: number;
  matchingCount: number;
  /** Lowest-percentile cutoff in the original 0–1 scale, or null if none. */
  cutoff: number | null;
};

function percentage(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : fallback;
}

/** Missing, non-finite, and out-of-range scores are not zero scores. */
export function summarizeConfidence(item: ConfidenceItem, threshold: number, rangeMin = 40, rangeMax = 60, label = "all"): ConfidenceSummary {
  const cutoff = percentage(threshold, 50) / 100;
  // Reject invalid ranges rather than silently widening the selection.  The
  // UI can keep the previous applied values while a new range is incomplete.
  const validRange = Number.isFinite(rangeMin) && Number.isFinite(rangeMax)
    && rangeMin >= 0 && rangeMax <= 100 && rangeMin <= rangeMax;
  const lower = rangeMin / 100;
  const upper = rangeMax / 100;
  let minimum: number | null = null;
  let rangeMinimum: number | null = null;
  let scoredObjects = 0;
  let unscoredObjects = 0;
  let lowObjects = 0;
  let rangeObjects = 0;
  for (const shape of item.shapes ?? []) {
    if (label !== "all" && shape?.label !== label) continue;
    const score = shape?.score;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
      unscoredObjects += 1;
      continue;
    }
    scoredObjects += 1;
    if (score < cutoff) lowObjects += 1;
    // Decimal percentages such as 29.1 / 100 can differ from a stored 0.291
    // by one floating-point ULP; keep genuinely equal boundaries inclusive.
    if (validRange && score + Number.EPSILON >= lower && score - Number.EPSILON <= upper) {
      rangeObjects += 1;
      rangeMinimum = rangeMinimum === null ? score : Math.min(rangeMinimum, score);
    }
    minimum = minimum === null ? score : Math.min(minimum, score);
  }
  return { minimum, scoredObjects, unscoredObjects, lowObjects, rangeObjects, rangeMinimum };
}

/**
 * `items` is the current non-confidence-filtered scope. In percentile mode,
 * use the lowest score per scored image, round the requested count up, and
 * include every image tied at the cutoff. Unscored images are never ranked.
 */
export function filterConfidenceItems<T extends ConfidenceItem>(items: readonly T[], options: ConfidenceOptions, label = "all"): ConfidenceResults<T> {
  if (items.length === 0) return { items: [], scoredCount: 0, unscoredCount: 0, matchingCount: 0, cutoff: null };
  const scored = items.map((item, index) => ({
    item, index,
    summary: summarizeConfidence(item, options.threshold, options.rangeMin, options.rangeMax, label),
  }));
  const scores = scored.flatMap(({ summary }) => summary.minimum === null ? [] : [summary.minimum]);
  let cutoff: number | null = null;
  if (options.mode === "percentile") {
    const requested = Math.ceil(scores.length * percentage(options.percentile, 20) / 100);
    if (requested > 0) {
      scores.sort((a, b) => a - b);
      cutoff = scores[requested - 1];
    }
  }
  const filtered = scored.filter(({ summary }) => {
    if (options.mode === "unscored") return summary.minimum === null;
    if (options.mode === "threshold") return summary.lowObjects > 0;
    if (options.mode === "range") return summary.rangeObjects > 0;
    if (options.mode === "percentile") return cutoff !== null && summary.minimum !== null && summary.minimum <= cutoff;
    return true;
  });
  if (options.sortLowest) {
    filtered.sort((a, b) => {
      const left = (options.mode === "range" ? a.summary.rangeMinimum : a.summary.minimum) ?? Infinity;
      const right = (options.mode === "range" ? b.summary.rangeMinimum : b.summary.minimum) ?? Infinity;
      return left - right || a.index - b.index;
    });
  }
  return {
    items: filtered.map(({ item }) => item),
    scoredCount: scores.length,
    unscoredCount: scored.length - scores.length,
    matchingCount: filtered.length,
    cutoff,
  };
}
