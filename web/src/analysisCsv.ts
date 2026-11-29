import { deriveAnalysisSample } from "./datasetAnalysisModel";
import type { Item } from "./types";

const COLUMNS = [
  "image_id",
  "relative_path",
  "labels",
  "classification",
  "shape_count",
  "min_model_confidence",
  "confidence_status",
  "annotation_status",
  "review_status",
  "is_confirmed_negative",
];

function csvCell(value: string | number | boolean | null): string {
  if (value === null) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function spreadsheetText(value: string, prefix = "'"): string {
  return /^(?:\s*[=+\-@＝＋－＠]|[\t\r\n])/u.test(value) ? `${prefix}${value}` : value;
}

export function buildAnalysisCsv(items: readonly Item[]): string {
  const rows = items.map((item) => {
    const { relativePath, labels, shapeCount, minConfidence, annotationStatus, reviewStatus } = deriveAnalysisSample(item);
    return [
      spreadsheetText(item.item_id),
      // This prefix keeps a formula-like filename usable as a relative path.
      spreadsheetText(relativePath, "./"),
      JSON.stringify(labels),
      spreadsheetText(item.classification ?? ""),
      shapeCount,
      minConfidence,
      minConfidence === null ? "unscored" : "scored",
      annotationStatus,
      reviewStatus,
      Boolean(item.review_negative),
    ].map(csvCell).join(",");
  });
  return `${[COLUMNS.join(","), ...rows].join("\r\n")}\r\n`;
}

export function downloadAnalysisCsv(items: readonly Item[], datasetName?: string): void {
  const name = datasetName?.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 80).replace(/^[.\s]+|[.\s]+$/g, "");
  const url = URL.createObjectURL(new Blob([buildAnalysisCsv(items)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name ? `${name}-analysis.csv` : "annotation-analysis.csv";
  link.hidden = true;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
