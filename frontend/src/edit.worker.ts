import { friendlyEditError, generateEditPDF } from "./editpdf";
import type { EditPDFJob, EditPhase } from "./edit-types";

export type EditWorkerJob = EditPDFJob & { type: "edit-export" };

export type EditWorkerMessage =
  | { type: "progress"; done: number; total: number; phase: EditPhase }
  | { type: "done"; data: Uint8Array }
  | { type: "error"; message: string };

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<EditWorkerJob>) => void) | null;
  postMessage: (message: EditWorkerMessage, transfer?: Transferable[]) => void;
};

ctx.onmessage = (event) => {
  const job = event.data;
  if (job?.type !== "edit-export") return;
  void run(job);
};

async function run(job: EditWorkerJob): Promise<void> {
  try {
    const bytes = await generateEditPDF(job, {
      fetch: (input, init) => fetch(input, init),
      onProgress: (done, total, phase) => ctx.postMessage({ type: "progress", done, total, phase }),
    });
    ctx.postMessage({ type: "done", data: bytes }, [bytes.buffer]);
  } catch (e) {
    ctx.postMessage({ type: "error", message: friendlyEditError(e) });
  }
}
