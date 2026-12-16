import type { RawSourceTextLine } from "./edit-types";

export type SourceTextWorkerRequest = {
  type: "extract";
  id: number;
  url: string;
  pageIndex: number;
};

export type SourceTextWorkerResponse =
  | { type: "result"; id: number; lines: RawSourceTextLine[] }
  | { type: "error"; id: number; message: string };

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<SourceTextWorkerRequest>) => void) | null;
  postMessage: (message: SourceTextWorkerResponse) => void;
};

type Core = typeof import("./sourceTextCore");
let corePromise: Promise<Core> | null = null;

function loadCore(): Promise<Core> {
  if (!corePromise) corePromise = import("./sourceTextCore");
  return corePromise;
}

// Install the listener synchronously before MuPDF's WASM finishes loading so
// early requests are queued rather than dropped while the module awaits init.
ctx.onmessage = (event) => {
  const req = event.data;
  if (req?.type !== "extract") return;
  void (async () => {
    try {
      const core = await loadCore();
      const lines = await core.extractSourcePageLines(req.url, req.pageIndex);
      ctx.postMessage({ type: "result", id: req.id, lines });
    } catch (e) {
      ctx.postMessage({
        type: "error",
        id: req.id,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  })();
};
