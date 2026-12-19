import type { Shape } from "./types";

type BoxReview = { class_name: string; source_sha256?: string; verdict: string; false_reason?: string; bbox: number[] };
type ImageReview = { image: string; box_reviews: BoxReview[] };
export type CvReport = { filename: string; images: ImageReview[] };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validBox(value: unknown): value is BoxReview {
  if (!record(value) || value.label_source !== "dataset_annotations" || value.bbox_format !== "normalized_xywh") return false;
  if (typeof value.class_name !== "string" || !value.class_name || value.class_name.length > 256 ||
      (value.verdict !== "true_alarm" && value.verdict !== "false_alarm")) return false;
  if (value.source_sha256 !== undefined && !(typeof value.source_sha256 === "string" && /^[a-f0-9]{64}$/.test(value.source_sha256))) return false;
  if (value.false_reason !== undefined && (typeof value.false_reason !== "string" || value.false_reason.length > 200)) return false;
  const box = value.bbox;
  return Array.isArray(box) && box.length === 4 && box.every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1) &&
    box[2] > 0 && box[3] > 0 && box[0] + box[2] <= 1.000001 && box[1] + box[3] <= 1.000001;
}

export function parseCvReport(input: unknown, filename: string): CvReport {
  if (!Array.isArray(input) || input.length > 500) throw Error("請選擇 CV Image Viewer 匯出的判定 JSON。");
  const images: ImageReview[] = [];
  for (const row of input) {
    if (!record(row) || typeof row.image !== "string" || row.image.length > 1024 ||
        row.image.split("/").some(part => !part || part === "." || part === ".." || /[\\\x00-\x1f\x7f]/.test(part))) {
      throw Error("報告含有無效的影像名稱。");
    }
    if (Array.isArray(row.box_reviews)) {
      const boxes = row.box_reviews.filter(validBox);
      if (boxes.length) images.push({ image: row.image, box_reviews: boxes });
    }
  }
  if (!images.length) throw Error("這份報告沒有資料集標註的逐框判定。");
  return { filename, images };
}

export function matchCvReview(report: CvReport, name: string, relativeFolder: string, uniqueName: boolean,
  sha: string, width: number, height: number, shapes: Shape[]) {
  const rows = report.images.filter(r => r.image.split("/").at(-1) === name);
  const exact = rows.filter(r => r.image === (relativeFolder ? relativeFolder + "/" + name : name));
  const candidates = exact.length ? exact : uniqueName ? rows : [];
  if (!candidates.length) return { message: rows.length ? "影像名稱重複，無法確認來源資料夾。" : "這份報告沒有目前影像的逐框判定。", notes: [] };
  const verified = candidates.filter(r => r.box_reviews.some(b => b.source_sha256 === sha));
  if (!verified.length) {
    const old = candidates.every(r => r.box_reviews.every(b => !b.source_sha256));
    return { message: old ? "舊版報告缺少原圖識別碼，請在新版 Viewer 重新判定並匯出。" : "報告中的原圖與目前影像內容不同。", notes: [] };
  }
  if (verified.length > 1) return { message: "多筆報告對應同一張原圖，請使用來源明確的一份判定。", notes: [] };
  const geometries = shapes.map(s => {
    if (!["rectangle", "polygon"].includes(s.shape_type) || !Array.isArray(s.points) || s.points.length < 2 ||
        !s.points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) return null;
    let [left, top] = s.points[0];
    let right = left, bottom = top;
    for (const [x, y] of s.points) {
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x); bottom = Math.max(bottom, y);
    }
    return [left / width, top / height, (right - left) / width, (bottom - top) / height];
  });
  const records = verified[0].box_reviews;
  const notes = records.flatMap(box => {
    if (box.source_sha256 !== sha) return [];
    const at = geometries.flatMap((g, i) => g && box.class_name === shapes[i].label &&
      g.every((n, j) => Math.abs(n - box.bbox[j]) <= .000003) ? [i] : []);
    return at.length === 1 ? [{ index: at[0], label: box.class_name, verdict: box.verdict === "false_alarm" ? "False" : "True", reason: box.false_reason ?? "" }] : [];
  });
  const count = new Map<number, number>();
  for (const note of notes) count.set(note.index, (count.get(note.index) ?? 0) + 1);
  const unique = notes.filter(n => count.get(n.index) === 1);
  const skipped = records.length - unique.length;
  return { message: `已核對 ${unique.length} 個框${skipped ? `，${skipped} 筆無法唯一對應目前的標註。` : "。"}`, notes: unique };
}
