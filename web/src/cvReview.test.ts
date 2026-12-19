import { expect, it } from "vitest";
import { matchCvReview, parseCvReport } from "./cvReview";
const sha = "a".repeat(64);
const shape = { label: "scratch", shape_type: "rectangle", points: [[20, 30], [60, 70]] };
const box = { class_name: "scratch", label_source: "dataset_annotations", bbox_format: "normalized_xywh",
  bbox: [.2, .3, .4, .4], verdict: "false_alarm", false_reason: "反光", source_sha256: sha };
const load = (rows: unknown) => parseCvReport(rows, "review.json");
it("confirms the exact image and uniquely matching box", () => {
  const report = load([{ image: "all/a.png", box_reviews: [box] }]);
  const verify = (hash: string, shapes = [shape], unique = true) => matchCvReview(report, "a.png", "", unique, hash, 100, 100, shapes);
  expect(verify(sha).notes).toEqual([{ index: 0, label: "scratch", verdict: "False", reason: "反光" }]);
  expect(verify("b".repeat(64)).notes).toEqual([]);
  expect(verify(sha, [shape, shape]).notes).toEqual([]);
  expect(verify(sha, [shape], false).notes).toEqual([]);
  expect(verify(sha, [{ ...shape, label: "dent" }]).notes).toEqual([]);
  expect(verify(sha, [{ ...shape, points: [[19, 30], [60, 70]] }]).notes).toEqual([]);
});
it("rejects ambiguous rows, duplicate decisions and reports without image identity", () => {
  const row = { image: "all/a.png", box_reviews: [box] };
  const verify = (rows: unknown) => matchCvReview(load(rows), "a.png", "", true, sha, 100, 100, [shape]);
  expect(verify([row, row]).notes).toEqual([]);
  expect(verify([{ ...row, box_reviews: [box, box] }]).notes).toEqual([]);
  expect(verify([{ ...row, box_reviews: [{ ...box, source_sha256: undefined }] }]).message).toContain("重新判定");
});
