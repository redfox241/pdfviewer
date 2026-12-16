import { api, errorText } from "./bridge";
import {
  EditFlowCancelled,
  runExtractFlow,
  runSaveFlow,
  type EditFlowDeps,
  type FlowRequest,
  type FlowResult,
} from "./editflow";
import type { EditPhase } from "./edit-types";
import type { EditWorkerJob, EditWorkerMessage } from "./edit.worker";
import type { DocInfo } from "./model";

interface ProgressUI {
  set(text: string, ratio: number): void;
  lock(): void;
  close(): void;
  onCancel(fn: () => void): void;
}

function showProgress(title: string): ProgressUI {
  const host = document.createElement("div");
  host.className = "print-progress";
  host.innerHTML = `
    <div class="print-progress-card" role="dialog" aria-modal="true" aria-label="${title}">
      <h2>${title}</h2>
      <div class="print-progress-track"><i></i></div>
      <p class="print-progress-detail">正在准备…</p>
      <div class="print-progress-actions"><button class="modal-btn ghost" type="button">取消</button></div>
    </div>`;
  document.body.append(host);
  const bar = host.querySelector<HTMLElement>(".print-progress-track i")!;
  const detail = host.querySelector<HTMLElement>(".print-progress-detail")!;
  const button = host.querySelector<HTMLButtonElement>(".print-progress-actions button")!;
  return {
    set(text, ratio) {
      detail.textContent = text;
      bar.style.width = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
    },
    lock() {
      button.disabled = true;
      button.textContent = "等待对话框";
      detail.textContent = "等待系统对话框…";
      bar.style.width = "100%";
    },
    close() {
      host.remove();
    },
    onCancel(fn) {
      button.addEventListener("click", () => {
        button.disabled = true;
        detail.textContent = "正在取消…";
        fn();
      });
    },
  };
}

function progressText(phase: EditPhase, done: number, total: number): string {
  switch (phase) {
    case "load":
      return "正在载入 PDF…";
    case "copy":
      return `正在整理页面 ${Math.min(done, total)}/${total}…`;
    case "draw":
      return `正在写入内容 ${Math.min(done, total)}/${total}…`;
    case "annotations":
      return "正在叠加标注…";
    case "save":
      return "正在写出 PDF…";
    default:
      return "正在准备…";
  }
}

function generateInWorker(
  job: EditWorkerJob,
  ui: ProgressUI,
  register: (worker: Worker, cancel: () => void) => void,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./edit.worker.ts", import.meta.url), { type: "module" });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      fn();
    };
    register(worker, () => finish(() => reject(new EditFlowCancelled())));
    worker.onmessage = (event: MessageEvent<EditWorkerMessage>) => {
      const msg = event.data;
      if (msg.type === "progress") {
        ui.set(progressText(msg.phase, msg.done, msg.total), msg.total > 0 ? Math.min(0.94, msg.done / msg.total) : 0.1);
        return;
      }
      if (msg.type === "done") finish(() => resolve(msg.data));
      else finish(() => reject(new Error(msg.message)));
    };
    worker.onerror = (event) => {
      finish(() => reject(new Error(event.message || "编辑模块启动失败")));
    };
    worker.postMessage(job);
  });
}

async function stageEditPDF(
  doc: Pick<DocInfo, "token">,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<string> {
  const res = await fetch("/edit/stage", {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "X-Doc-Token": doc.token,
    },
    body: bytes as unknown as BodyInit,
    signal,
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).trim();
    throw new Error(text.slice(0, 300) || `暂存编辑文件失败（HTTP ${res.status}）`);
  }
  const data = (await res.json()) as { id?: string };
  if (!data.id) throw new Error("暂存编辑文件失败：响应缺少 id");
  return data.id;
}

export interface ExecuteFlowOptions {
  openSaved: (path: string) => Promise<void>;
  toast: (message: string, kind?: "info" | "error", action?: { label: string; onClick: () => void }) => void;
}

/** Runs the worker/stage/save pipeline with a cancelable progress overlay. */
export async function executeEditExport(
  mode: "save" | "extract",
  req: FlowRequest,
  _doc: Pick<DocInfo, "token">,
  opts: ExecuteFlowOptions,
): Promise<FlowResult> {
  const ui = showProgress(mode === "save" ? "正在保存编辑副本…" : "正在提取所选页面…");
  let cancelled = false;
  let cancelWorker: (() => void) | null = null;
  let abortStage: AbortController | null = null;

  const markCancelled = () => {
    if (cancelled) return;
    cancelled = true;
    cancelWorker?.();
    abortStage?.abort();
  };
  ui.onCancel(markCancelled);

  const guard = () => {
    if (cancelled) throw new EditFlowCancelled();
  };

  const deps: EditFlowDeps = {
    toast: opts.toast,
    logError: async (message) => {
      try {
        await api.logError(message);
      } catch {
        /* ignore */
      }
    },
    generate: async (job) => {
      guard();
      ui.set("正在载入 PDF…", 0.02);
      const workerJob: EditWorkerJob = { ...job, type: "edit-export" };
      const bytes = await generateInWorker(workerJob, ui, (worker, cancel) => {
        cancelWorker = cancel;
        void worker;
      });
      cancelWorker = null;
      guard();
      return bytes;
    },
    stage: async (bytes, token) => {
      guard();
      ui.set("正在暂存编辑文件…", 0.95);
      abortStage = new AbortController();
      try {
        const id = await stageEditPDF({ token }, bytes, abortStage.signal);
        guard();
        return id;
      } finally {
        abortStage = null;
      }
    },
    discardStaged: async (id) => {
      try {
        await api.discardStagedPDF(id);
      } catch {
        /* ignore */
      }
    },
    saveEditedPDF: async (id, defaultName, kind, protectedPaths) => {
      guard();
      ui.set("正在等待保存位置…", 0.99);
      ui.lock();
      return api.saveEditedPDF(id, defaultName, kind, protectedPaths);
    },
    openSaved: opts.openSaved,
    reveal: (path) => {
      void api.reveal(path).catch(() => undefined);
    },
  };

  try {
    return mode === "save"
      ? await runSaveFlow(req, deps)
      : await runExtractFlow(req, deps);
  } catch (e) {
    // Defensive: runFlow catches its own errors; keep cancellation mapping here.
    if (e instanceof EditFlowCancelled) {
      opts.toast("已取消");
      return { status: "cancelled" };
    }
    opts.toast(`操作失败：${errorText(e)}`, "error");
    return { status: "error", error: errorText(e) };
  } finally {
    ui.close();
  }
}
