import type { Annotation } from "./types";

export type ViewerTask = {
  taskId: string;
  manifest: string;
  item: string;
  preview: string;
  annotation: Annotation;
  labels: string[];
};
export type ViewerSession = ViewerTask & {
  submit: (draft: Annotation) => void;
  saving: boolean;
  error: string;
};

// Only send the task geometry and original transport identity to the Viewer.
// Local working-copy paths, image data and project metadata must stay local.
export function prepareViewerResult(source: Annotation, draft: Annotation): Annotation {
  if (!draft.shapes.length && !source.shapes.length) throw new Error("請先補標物件，或取消並返回 Viewer。");
  const shapes = draft.shapes.map(({ label, points, shape_type }) => {
    if (shape_type !== "rectangle" && shape_type !== "polygon") {
      throw new Error("Viewer 目前接受矩形和多邊形。請先轉換其他圖形再送回。");
    }
    return { label, points, shape_type, flags: {}, group_id: null };
  });
  return { version: "5.5.0", imagePath: source.imagePath, imageWidth: source.imageWidth,
    imageHeight: source.imageHeight, imageData: null, flags: {}, shapes };
}
