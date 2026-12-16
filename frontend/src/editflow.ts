import { editFileName } from "./editcore";
import type { EditAsset, EditObject, EditPDFJob, EditPage } from "./edit-types";
import type { Annotation, DocInfo } from "./model";

export const LARGE_SIZE_BYTES = 100 * 1024 * 1024;
export const LARGE_PAGE_COUNT = 500;

export function needsLargeEditConfirm(sizeBytes: number, pages: number): boolean {
  return sizeBytes > LARGE_SIZE_BYTES || pages > LARGE_PAGE_COUNT;
}

export type FlowStatus = "saved" | "cancelled" | "error";

export interface FlowResult {
  status: FlowStatus;
  path?: string;
  error?: string;
}

export class EditFlowCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "EditFlowCancelled";
  }
}

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface EditFlowDeps {
  toast: (message: string, kind?: "info" | "error", action?: ToastAction) => void;
  logError: (message: string) => Promise<void>;
  generate: (job: EditPDFJob) => Promise<Uint8Array>;
  stage: (bytes: Uint8Array, token: string) => Promise<string>;
  discardStaged: (id: string) => Promise<void>;
  saveEditedPDF: (
    id: string,
    defaultName: string,
    kind: "save" | "extract",
    protectedPaths: string[],
  ) => Promise<string>;
  openSaved: (path: string) => Promise<void>;
  reveal: (path: string) => void;
}

export interface FlowRequest {
  doc: Pick<DocInfo, "token" | "name">;
  pages: EditPage[];
  objects: EditObject[];
  assets: Record<string, EditAsset>;
  externalSources: Record<string, { url: string }>;
  annotations: Annotation[];
  includeAnnotations: boolean;
  protectedPaths: string[];
  fontUrl: string;
  originalUrl: string;
}

export function buildEditJob(req: FlowRequest, mode: "save" | "extract"): EditPDFJob {
  return {
    mode,
    originalUrl: req.originalUrl,
    fontUrl: req.fontUrl,
    pages: req.pages,
    objects: req.objects,
    assets: req.assets,
    externalSources: req.externalSources,
    includeAnnotations: mode === "save" ? req.includeAnnotations : false,
    annotations: req.annotations,
  };
}

async function runFlow(
  mode: "save" | "extract",
  req: FlowRequest,
  deps: EditFlowDeps,
): Promise<FlowResult> {
  if (!req.pages.length) {
    deps.toast("至少保留一页", "error");
    return { status: "error", error: "至少保留一页" };
  }
  let stageId = "";
  let consumed = false;
  try {
    const job = buildEditJob(req, mode);
    const bytes = await deps.generate(job);
    stageId = await deps.stage(bytes, req.doc.token);
    const saved = await deps.saveEditedPDF(
      stageId,
      editFileName(req.doc.name, mode),
      mode,
      [...new Set(req.protectedPaths)],
    );
    if (!saved) {
      await deps.discardStaged(stageId).catch(() => undefined);
      stageId = "";
      deps.toast("已取消保存");
      return { status: "cancelled" };
    }
    consumed = true;
    if (mode === "save") {
      deps.toast(`已保存到 ${saved}`, "info", {
        label: "显示文件",
        onClick: () => deps.reveal(saved),
      });
      try {
        await deps.openSaved(saved);
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        deps.toast(`已保存，但无法自动打开：${detail}`, "error");
      }
    } else {
      deps.toast(`已提取 ${req.pages.length} 页`, "info", {
        label: "打开",
        onClick: () => void deps.openSaved(saved).catch(() => undefined),
      });
    }
    return { status: "saved", path: saved };
  } catch (e) {
    const cancelled =
      e instanceof EditFlowCancelled ||
      (e instanceof Error && /cancelled/i.test(e.message));
    if (stageId && !consumed) {
      await deps.discardStaged(stageId).catch(() => undefined);
    }
    if (cancelled) {
      deps.toast("已取消");
      return { status: "cancelled" };
    }
    const detail = e instanceof Error ? e.message : String(e ?? "未知错误");
    void deps.logError(`${mode === "save" ? "save" : "extract"} edit failed: ${detail}`);
    deps.toast(`${mode === "save" ? "保存" : "提取"}失败：${detail}`, "error");
    return { status: "error", error: detail };
  }
}

export function runSaveFlow(req: FlowRequest, deps: EditFlowDeps): Promise<FlowResult> {
  return runFlow("save", req, deps);
}

export function runExtractFlow(req: FlowRequest, deps: EditFlowDeps): Promise<FlowResult> {
  return runFlow("extract", req, deps);
}

export type UnsavedChoice = "save" | "discard" | "cancel";

export async function resolveUnsavedGuard(
  dirty: boolean,
  choose: () => Promise<UnsavedChoice>,
  save: () => Promise<boolean>,
): Promise<boolean> {
  if (!dirty) return true;
  const choice = await choose();
  if (choice === "discard") return true;
  if (choice === "save") return await save();
  return false;
}

export function advancedFeatureWarning(features: string[]): string {
  if (!features.length) return "";
  return `检测到原文档包含 ${features.join("、")}，页面结构变化后可能无法完整保留。`;
}
