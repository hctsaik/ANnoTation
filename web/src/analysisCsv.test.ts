import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAnalysisCsv, downloadAnalysisCsv } from "./analysisCsv";
import type { Item, Shape } from "./types";

function item(item_id: string, name: string, fields: Partial<Item> = {}): Item {
  return { item_id, name, image_url: "image", ...fields };
}

function rectangle(label: string, score?: number): Shape {
  return { label, shape_type: "rectangle", points: [[1, 2], [3, 4]], score };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("analysis cohort CSV", () => {
  it("writes only the supplied images in order with relative paths and current annotation metadata", () => {
    const csv = buildAnalysisCsv([
      item("item-b", "panel.png", { relative_folder: "工線二/night", review_status: "approved", review_negative: true }),
      item("item-a", "panel.png", { relative_folder: "工線一", shapes: [rectangle("dent", 0.93), rectangle("dent", 0.23)], classification: "NG", review_status: "rejected" }),
      item("item-c", "panel.png", { shapes: [rectangle("scratch", 0)], review_status: "pending" }),
    ]);

    expect(csv.split("\r\n")).toEqual([
      "image_id,relative_path,labels,classification,shape_count,min_model_confidence,confidence_status,annotation_status,review_status,is_confirmed_negative",
      "item-b,工線二/night/panel.png,[],,0,,unscored,negative,approved,true",
      'item-a,工線一/panel.png,"[""dent""]",NG,2,0.23,scored,annotated,rejected,false',
      'item-c,panel.png,"[""scratch""]",,1,0,scored,annotated,pending,false',
      "",
    ]);
  });

  it("escapes CSV delimiters and keeps formula-looking paths relative", () => {
    const csv = buildAnalysisCsv([
      item("item-a", '=工線,"二"\nshift.png', { classification: "=2+2" }),
      item("item-b", '工線,"一".png'),
    ]);
    expect(csv).toContain('item-a,"./=工線,""二""\nshift.png",[],\'=2+2,');
    expect(csv).toContain('item-b,"工線,""一"".png",[]');
  });

  it("downloads the CSV with a portable filename and releases the browser object URL", () => {
    vi.useFakeTimers();
    const cohort = [item("item-a", "panel.png")];
    const createObjectURL = vi.fn().mockReturnValue("blob:analysis-cohort");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.href).toBe("blob:analysis-cohort");
      expect(this.download).toBe("工線_夜班-analysis.csv");
      expect(this.isConnected).toBe(true);
    });

    downloadAnalysisCsv(cohort, "工線/夜班");

    expect(click).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: "text/csv;charset=utf-8", size: new Blob([buildAnalysisCsv(cohort)]).size }));
    expect(document.querySelector('a[download="工線_夜班-analysis.csv"]')).toBeNull();
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:analysis-cohort");
  });
});
