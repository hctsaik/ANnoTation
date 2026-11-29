import type { Item, Shape } from "./types";

export const CONFIDENCE_BUCKETS = ["low", "mid", "good", "high", "unscored"] as const;
export type ConfidenceBucket = (typeof CONFIDENCE_BUCKETS)[number];
type ReviewStatus = NonNullable<Item["review_status"]>;
type AnnotationStatus = "annotated" | "classification_only" | "negative" | "unannotated";
type Triage = "pending-low" | "rejected" | "unannotated";

export type AnalysisFilters = {
  label: string | null;
  confidence: ConfidenceBucket | "all";
  review: ReviewStatus | "all";
  folder: string | null;
  query: string;
  triage: Triage | "all";
};

export const EMPTY_ANALYSIS_FILTERS: AnalysisFilters = {
  label: null,
  confidence: "all",
  review: "all",
  folder: null,
  query: "",
  triage: "all",
};

export type AnalysisSample = {
  item: Item;
  relativePath: string;
  labels: string[];
  shapeCount: number;
  minConfidence: number | null;
  confidenceBucket: ConfidenceBucket;
  annotationStatus: AnnotationStatus;
  reviewStatus: ReviewStatus;
};

type ClassCount = { label: string; imageCount: number; objectCount: number };

export function minimumAnnotationConfidence(shapes: readonly Shape[] = []): number | null {
  let minimum: number | null = null;
  for (const { score } of shapes) {
    if (typeof score === "number" && score >= 0 && score <= 1) {
      minimum = minimum === null ? score : Math.min(minimum, score);
    }
  }
  return minimum;
}

function scoreBucket(score: number | null): ConfidenceBucket {
  if (score === null) return "unscored";
  if (score < 0.5) return "low";
  if (score < 0.7) return "mid";
  if (score < 0.9) return "good";
  return "high";
}

function hasLabel(label: unknown): label is string {
  return typeof label === "string" && Boolean(label.trim());
}

export function deriveAnalysisSample(item: Item): AnalysisSample {
  const labels = [...new Set((item.shapes?.map((shape) => shape.label) ?? item.labels ?? []).filter(hasLabel))];
  const relativePath = item.relative_folder ? `${item.relative_folder}/${item.name}` : item.name;
  const shapeCount = item.shapes?.length ?? item.shape_count ?? 0;
  const minConfidence = minimumAnnotationConfidence(item.shapes);
  let annotationStatus: AnnotationStatus = "unannotated";
  if (shapeCount > 0) annotationStatus = "annotated";
  else if (item.review_negative) annotationStatus = "negative";
  else if (item.classification || item.has_classification) annotationStatus = "classification_only";

  return {
    item,
    relativePath,
    labels,
    shapeCount,
    minConfidence,
    confidenceBucket: scoreBucket(minConfidence),
    annotationStatus,
    reviewStatus: item.review_status ?? "pending",
  };
}

export function analyzeDataset(
  items: readonly Item[],
  filters: AnalysisFilters,
  pinnedIds?: ReadonlySet<string>,
) {
  const samples: AnalysisSample[] = [];
  const classCounts = new Map<string, ClassCount>();
  const folderCounts = new Map<string, number>();
  const histogram: Record<ConfidenceBucket, number> = { low: 0, mid: 0, good: 0, high: 0, unscored: 0 };
  const triageCounts: Record<Triage, number> = { "pending-low": 0, rejected: 0, unannotated: 0 };
  const normalize = (value: string) => value.trim().normalize("NFC").replaceAll("\\", "/").toLocaleLowerCase();
  const query = normalize(filters.query);
  const summary = {
    total: 0, withObjects: 0, unannotated: 0, negative: 0, classified: 0,
    pending: 0, approved: 0, rejected: 0,
  };

  for (const item of items) {
    const sample = deriveAnalysisSample(item);
    const folder = item.relative_folder ?? "";
    const matchesLabel = filters.label === null || sample.labels.includes(filters.label);
    const matchesConfidence = filters.confidence === "all" || sample.confidenceBucket === filters.confidence;
    const matchesReview = filters.review === "all" || sample.reviewStatus === filters.review;
    const matchesFolder = filters.folder === null || folder === filters.folder;
    const matchesQuery = !query || [sample.relativePath, item.item_id, item.classification ?? "", ...sample.labels]
      .some((value) => normalize(value).includes(query));
    const pendingLow = sample.reviewStatus === "pending" && sample.confidenceBucket === "low";
    const rejected = sample.reviewStatus === "rejected";
    const unannotated = sample.annotationStatus === "unannotated";
    const triageFlags = { "pending-low": pendingLow, rejected, unannotated };
    const matchesTriage = filters.triage === "all" || triageFlags[filters.triage];
    const matchesTextAndTriage = matchesQuery && matchesTriage;

    if (matchesQuery && matchesLabel && matchesConfidence && matchesReview && matchesFolder) {
      triageCounts["pending-low"] += Number(pendingLow);
      triageCounts.rejected += Number(rejected);
      triageCounts.unannotated += Number(unannotated);
    }

    // Leave each facet's own filter out so a chart click shows the samples counted in that category.
    if (matchesTextAndTriage && matchesLabel && matchesReview && matchesFolder) histogram[sample.confidenceBucket]++;
    const showsInClassDistribution = matchesTextAndTriage && matchesConfidence && matchesReview && matchesFolder;
    for (const label of sample.labels) {
      const count = classCounts.get(label) ?? { label, imageCount: 0, objectCount: 0 };
      if (showsInClassDistribution) count.imageCount++;
      classCounts.set(label, count);
    }
    if (showsInClassDistribution) {
      for (const shape of item.shapes ?? []) {
        const count = classCounts.get(shape.label);
        if (count) count.objectCount++;
      }
    }
    const folderCount = folderCounts.get(folder) ?? 0;
    folderCounts.set(folder, folderCount + Number(matchesTextAndTriage && matchesLabel && matchesConfidence && matchesReview));

    const included = pinnedIds
      ? pinnedIds.has(item.item_id)
      : matchesTextAndTriage && matchesLabel && matchesConfidence && matchesReview && matchesFolder;
    if (!included) continue;

    samples.push(sample);
    if (sample.annotationStatus === "annotated") summary.withObjects++;
    if (sample.annotationStatus === "negative") summary.negative++;
    if (sample.annotationStatus === "unannotated") summary.unannotated++;
    if (item.classification || item.has_classification) summary.classified++;
    summary[sample.reviewStatus]++;
  }

  summary.total = samples.length;
  const classDistribution = [...classCounts.values()].sort((left, right) =>
    right.imageCount - left.imageCount || right.objectCount - left.objectCount || left.label.localeCompare(right.label),
  );
  const folders = [...folderCounts.entries()]
    .map(([folder, count]) => ({ folder, count }))
    .sort((left, right) => left.folder.localeCompare(right.folder));
  return { samples, classDistribution, histogram, folders, summary, triageCounts };
}
