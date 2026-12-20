export type Stage = "data" | "analysis" | "workspace" | "review" | "export";

export type Manifest = {
  manifest_id: string;
  name: string;
  source_type: string;
  created_at: string;
  item_count: number;
};

export type LocalSourcePreview = {
  total: number;
  unreadable: number;
  formats: Record<string, number>;
  samples: Array<{ path: string; width: number | null; height: number | null; jpeg: string }>;
};

export type PendingLvHandoff = {
  id: string;
  folder_path: string;
  name: string;
  task: string;
  created_at: string;
  count: number | null;
};

export type RemoteDataset = {
  dataset_id: string;
  name: string;
  item_count: number;
};

export type IwiscTenant = {
  tenant_id: string;
  system_name: string;
  server_host_name: string;
  target_format: string;
  has_api_token: boolean;
  result_delivery_configured?: boolean;
};

export type IwiscTask = {
  ant_id: string;
  ant_active: number;
  ant_period: string;
  external_context: Record<string, string>;
};

export type LinkedIwiscTask = {
  task_id: string;
  ant_id: string;
  ant_active: number;
  annotated_by: string;
  delivery_status: string;
  new_classification?: string | null;
};

/** Oriented image pixels. The right and bottom edges are exclusive. */
export type MaskPatch = {
  x: number;
  y: number;
  width: number;
  height: number;
  png_base64: string;
};

export type Shape = {
  label: string;
  shape_type: string;
  points: number[][];
  score?: number | null;
  group_id?: number | null;
  description?: string;
  difficult?: boolean;
  flags?: Record<string, unknown>;
  [key: string]: unknown;
};

export type Annotation = {
  version?: string;
  flags?: Record<string, unknown>;
  shapes: Shape[];
  imagePath?: string;
  imageData?: string | null;
  imageHeight?: number;
  imageWidth?: number;
  [key: string]: unknown;
};

export const WORK_STATES = {
  unlabeled: "未標註", labeled: "已標註", negative: "已確認正常",
  needs_review: "待確認", verified: "已驗證", excluded: "排除",
} as const;
export type WorkState = keyof typeof WORK_STATES;
export type WorkAction = "confirm_negative" | "flag" | "verify" | "exclude" | "reset";
export type WorkDecision = {
  item_id: string;
  work_state: WorkState;
  work_revision: string;
  work_reason: string;
  status: "pending" | "approved" | "rejected";
  comment: string;
  review_negative: boolean;
  reviewer: string;
  timestamp: string;
};

export type Item = {
  work_state?: WorkState;
  work_reason?: string;
  item_id: string;
  name: string;
  relative_folder?: string;
  width?: number | null;
  height?: number | null;
  image_url: string;
  has_annotation?: boolean;
  has_bbox?: boolean;
  has_classification?: boolean;
  classification?: string;
  max_conf?: number;
  shape_count?: number;
  annotation_modified_at?: string;
  annotation_file_state?: "present" | "empty" | "missing";
  labels?: string[];
  class_source_labels?: string[];
  review_status?: "pending" | "approved" | "rejected";
  review_comment?: string;
  review_negative?: boolean;
  reviewer?: string;
  reviewed_at?: string;
  shapes?: Shape[];
};

export type HandoffReviewPair = {
  left_item_id: string;
  right_item_id: string;
  left_filename: string;
  right_filename: string;
  left_split: string;
  right_split: string;
  distance: number;
};

export type HandoffReviewContext = {
  handoff_id: string;
  task: "verify";
  kind: "duplicate_pair_review";
  method: "phash" | "embedding";
  cross_split_only: boolean;
  instructions: string;
  pairs: HandoffReviewPair[];
};

export type CanvasView = { zoom: number; x: number; y: number };
export type WorkPosition = CanvasView & { manifest_id: string; item_id: string; label: string };

export type Workspace = {
  lv_handoff_id?: string | null;
  folder_access?: "local" | "authorized" | "renew" | "resend";
  manifest_id: string;
  manifest_name: string;
  total: number;
  annotated: number;
  pending: number;
  labels: string[];
  classification_labels: string[];
  annotation_tool: string;
  iwisc_task?: LinkedIwiscTask | null;
  handoff_context?: HandoffReviewContext | null;
  items: Item[];
};

export type LabelAnalysis = {
  manifest_id: string;
  label_map: Record<string, number>;
  label_counts: Record<string, number>;
  near_dupes: [string, string, number?][];
  classification_counts: Record<string, number>;
  total_items: number;
  annotated_xany: number;
  export_count: number;
};

export type ExportPolicy = "streamlit" | "qualified";

export type ExportScope = {
  total_items: number;
  included_items: number;
  annotated_items: number;
  negative_items: number;
  classified_items: number;
  excluded_items: number;
  excluded_by_reason: Record<string, number>;
  mask_conflicts?: Array<{ item_id: string; name: string; formats: string[] }>;
  excluded_examples: Array<{ name: string; reason: string; work_reason?: string }>;
  confirmation_items?: number;
  revision: string;
};

export type ExportResult = {
  mode: string;
  error?: string | null;
  total_items?: number;
  annotated_items?: number;
  classified_items?: number;
  validation_issues?: Array<{ severity: "error" | "warning" | "info" | string; code: string; item_id: string; message: string }>;
  exports?: Record<string, string>;
  export_count?: number;
  split_counts?: Record<"train" | "val" | "test", number>;
  classification_counts?: Record<string, number>;
  label_counts?: Record<string, number>;
  handoff_delivered?: boolean;
  scope?: ExportScope;
};

export type ExportHistoryEntry = {
  export_id: string;
  format: string;
  item_count: number;
  created_at: string;
  output_path?: string;
};
