import { describe, expect, it } from "vitest";
import { analyzeDataset, deriveAnalysisSample, EMPTY_ANALYSIS_FILTERS } from "./datasetAnalysisModel";
import type { Item, Shape } from "./types";

function shape(label: string, score?: number | null, shapeType = "rectangle"): Shape {
  const points = shapeType === "rectangle" ? [[0, 0], [2, 2]] : [[0, 0], [2, 0], [2, 2]];
  return { label, score, shape_type: shapeType, points };
}

function image(id: string, fields: Partial<Item> = {}): Item {
  return { item_id: id, name: `${id}.jpg`, image_url: "image", ...fields };
}

const images = [
  image("mixed", {
    relative_folder: "line A/07",
    shapes: [shape("scratch", 0.97), shape("scratch", 0.25), shape("dent", null)],
    max_conf: 0.97,
  }),
  image("passed", { relative_folder: "line A/07", shapes: [shape("dent", 0.95)], review_status: "approved" }),
  image("manual", { shapes: [shape("scratch")], review_status: "rejected" }),
  image("negative", { has_annotation: true, review_negative: true, review_status: "approved" }),
  image("classification", { classification: "ready", has_classification: true }),
  image("unannotated"),
];

describe("dataset analysis", () => {
  it("finds the lowest scored annotation per image, including model polygons and exact confidence boundaries", () => {
    const scores = [0, 0.4999, 0.5, 0.7, 0.9, 1, null, NaN, Infinity, -0.01, 1.01];
    const samples = scores.map((score) => deriveAnalysisSample(image(String(score), {
      shapes: [shape("scratch", score, "polygon"), shape("scratch")],
    })));

    expect(samples.map((sample) => sample.confidenceBucket)).toEqual([
      "low", "low", "mid", "good", "high", "high",
      "unscored", "unscored", "unscored", "unscored", "unscored",
    ]);
    expect(deriveAnalysisSample(images[0])).toMatchObject({
      minConfidence: 0.25, confidenceBucket: "low", shapeCount: 3, relativePath: "line A/07/mixed.jpg",
    });
  });

  it("counts classes by distinct image and annotated object and separates review and annotation states", () => {
    const result = analyzeDataset(images, EMPTY_ANALYSIS_FILTERS);

    expect(result.classDistribution).toEqual([
      { label: "scratch", imageCount: 2, objectCount: 3 },
      { label: "dent", imageCount: 2, objectCount: 2 },
    ]);
    expect(result.histogram).toEqual({ low: 1, mid: 0, good: 0, high: 1, unscored: 4 });
    expect(result.summary).toEqual({
      total: 6, withObjects: 3, unannotated: 1, negative: 1, classified: 1,
      pending: 3, approved: 2, rejected: 1,
    });
    expect(result.samples.map((sample) => sample.annotationStatus)).toEqual([
      "annotated", "annotated", "annotated", "negative", "classification_only", "unannotated",
    ]);
  });

  it("keeps chart counts and table results consistent when combining filters", () => {
    const result = analyzeDataset(images, {
      ...EMPTY_ANALYSIS_FILTERS,
      label: "dent", confidence: "low", folder: "line A/07", review: "pending",
    });

    expect(result.samples.map(({ item }) => item.item_id)).toEqual(["mixed"]);
    expect(result.histogram.low).toBe(1);
    expect(result.classDistribution.find(({ label }) => label === "dent")?.imageCount).toBe(1);
    expect(result.folders).toEqual([{ folder: "", count: 0 }, { folder: "line A/07", count: 1 }]);
  });

  it("distinguishes the root folder and a real class named all from cleared filters", () => {
    const items = [
      ...images,
      image("rootAll", { shapes: [shape("all")] }),
      image("nestedAll", { relative_folder: "all", shapes: [shape("all")] }),
    ];
    const result = analyzeDataset(items, { ...EMPTY_ANALYSIS_FILTERS, label: "all", folder: "" });
    expect(result.samples.map(({ item }) => item.item_id)).toEqual(["rootAll"]);
  });

  it("preserves pinned membership while showing current annotation and review data", () => {
    const pinned = new Set(["mixed", "unannotated", "missing"]);
    const items = images.map((item) => item.item_id === "mixed" ? { ...item, review_status: "approved" as const } : item);
    const result = analyzeDataset(items, { ...EMPTY_ANALYSIS_FILTERS, review: "pending" }, pinned);

    expect(result.samples.map(({ item, reviewStatus }) => [item.item_id, reviewStatus]))
      .toEqual([["mixed", "approved"], ["unannotated", "pending"]]);
    expect(result.summary).toMatchObject({ total: 2, pending: 1, approved: 1 });
    expect(result.histogram.low).toBe(0);
  });

  it("combines path, label, and classification searching with triage and existing facets", () => {
    const result = analyzeDataset(images, { ...EMPTY_ANALYSIS_FILTERS, query: "LINE A\\07", triage: "pending-low" });
    expect(result.samples.map(({ item }) => item.item_id)).toEqual(["mixed"]);
    expect(result.triageCounts).toEqual({ "pending-low": 1, rejected: 0, unannotated: 0 });
    expect(analyzeDataset(images, { ...EMPTY_ANALYSIS_FILTERS, query: "scratch" }).samples).toHaveLength(2);
    expect(analyzeDataset(images, { ...EMPTY_ANALYSIS_FILTERS, query: "ready" }).samples.map(({ item }) => item.item_id)).toEqual(["classification"]);
    expect(analyzeDataset(images, { ...EMPTY_ANALYSIS_FILTERS, triage: "unannotated" }).samples.map(({ item }) => item.item_id)).toEqual(["unannotated"]);
  });
});
