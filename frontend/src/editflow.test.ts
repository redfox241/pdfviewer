import { describe, expect, it, vi } from "vitest";
import {
  EditFlowCancelled,
  advancedFeatureWarning,
  buildEditJob,
  needsLargeEditConfirm,
  resolveUnsavedGuard,
  runExtractFlow,
  runSaveFlow,
  type EditFlowDeps,
  type FlowRequest,
} from "./editflow";
import type { EditObject, EditPage } from "./edit-types";
import type { Annotation } from "./model";

const pages: EditPage[] = [
  {
    id: "p1",
    kind: "original",
    sourceIndex: 0,
    rotationDelta: 0,
    baseWidth: 300,
    baseHeight: 400,
    baseRotation: 0,
  },
  {
    id: "p2",
    kind: "original",
    sourceIndex: 1,
    rotationDelta: 0,
    baseWidth: 300,
    baseHeight: 400,
    baseRotation: 0,
  },
];

const objects: EditObject[] = [
  {
    id: "o1",
    pageId: "p1",
    kind: "whiteout",
    x: 0.1,
    y: 0.1,
    w: 0.2,
    h: 0.2,
    rotation: 0,
    color: "#fff",
  },
];

const annotations: Annotation[] = [];

function req(overrides: Partial<FlowRequest> = {}): FlowRequest {
  return {
    doc: { token: "tok", name: "book.pdf" },
    pages,
    objects,
    assets: {},
    externalSources: { ext: { url: "/pdf/ext" } },
    annotations,
    includeAnnotations: false,
    protectedPaths: ["/tmp/book.pdf", "/tmp/external.pdf"],
    fontUrl: "/fonts/NotoSansSC-Regular.ttf",
    originalUrl: "/pdf/tok",
    ...overrides,
  };
}

function deps(overrides: Partial<EditFlowDeps> = {}) {
  const order: string[] = [];
  const saved = "/tmp/out.pdf";
  const base: EditFlowDeps = {
    toast: vi.fn(),
    logError: vi.fn(async () => undefined),
    generate: vi.fn(async (job) => {
      order.push(`generate:${job.mode}:${job.includeAnnotations}`);
      return new Uint8Array([1, 2, 3]);
    }),
    stage: vi.fn(async () => {
      order.push("stage");
      return "stage-1";
    }),
    discardStaged: vi.fn(async () => {
      order.push("discard");
    }),
    saveEditedPDF: vi.fn(async () => {
      order.push("saveDialog");
      return saved;
    }),
    openSaved: vi.fn(async () => {
      order.push("openSaved");
    }),
    reveal: vi.fn(),
  };
  return { deps: { ...base, ...overrides }, base, order };
}

describe("edit flow helpers", () => {
  it("flags large documents by size or page count", () => {
    expect(needsLargeEditConfirm(100 * 1024 * 1024, 10)).toBe(false);
    expect(needsLargeEditConfirm(100 * 1024 * 1024 + 1, 10)).toBe(true);
    expect(needsLargeEditConfirm(10, 501)).toBe(true);
    expect(needsLargeEditConfirm(10, 500)).toBe(false);
  });

  it("builds jobs with annotations only on save when requested", () => {
    const save = buildEditJob(req({ includeAnnotations: true }), "save");
    expect(save.includeAnnotations).toBe(true);
    expect(save.annotations).toBe(annotations);
    const extract = buildEditJob(req({ includeAnnotations: true }), "extract");
    expect(extract.includeAnnotations).toBe(false);
  });

  it("formats advanced feature warnings", () => {
    expect(advancedFeatureWarning([])).toBe("");
    expect(advancedFeatureWarning(["书签", "表单域"])).toContain("书签、表单域");
  });
});

describe("save flow", () => {
  it("generates, stages, saves with defaults, reveals and opens the new file", async () => {
    const { deps: d, order } = deps();
    const res = await runSaveFlow(req(), d);
    expect(res).toEqual({ status: "saved", path: "/tmp/out.pdf" });
    expect(order).toEqual(["generate:save:false", "stage", "saveDialog", "openSaved"]);
    expect(d.saveEditedPDF).toHaveBeenCalledWith(
      "stage-1",
      "book-edited.pdf",
      "save",
      ["/tmp/book.pdf", "/tmp/external.pdf"],
    );
    expect(d.toast).toHaveBeenCalledWith(
      "已保存到 /tmp/out.pdf",
      "info",
      expect.objectContaining({ label: "显示文件" }),
    );
  });

  it("passes includeAnnotations and annotations through to the job", async () => {
    const anns: Annotation[] = [
      {
        id: "a1",
        type: "note",
        page: 1,
        color: "#fff",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];
    const generate = vi.fn(async (job) => {
      expect(job.includeAnnotations).toBe(true);
      expect(job.annotations).toBe(anns);
      return new Uint8Array([1]);
    });
    const { deps: d } = deps({ generate });
    await runSaveFlow(req({ includeAnnotations: true, annotations: anns }), d);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("treats a cancelled save panel as cancelled and discards the staged file", async () => {
    const { deps: d } = deps({
      saveEditedPDF: vi.fn(async () => ""),
    });
    const res = await runSaveFlow(req(), d);
    expect(res.status).toBe("cancelled");
    expect(d.discardStaged).toHaveBeenCalledWith("stage-1");
    expect(d.openSaved).not.toHaveBeenCalled();
  });

  it("treats a cancelled worker as cancelled without opening files", async () => {
    const { deps: d } = deps({
      generate: vi.fn(async () => {
        throw new EditFlowCancelled();
      }),
    });
    const res = await runSaveFlow(req(), d);
    expect(res.status).toBe("cancelled");
    expect(d.stage).not.toHaveBeenCalled();
    expect(d.saveEditedPDF).not.toHaveBeenCalled();
    expect(d.toast).toHaveBeenCalledWith("已取消");
  });

  it("reports generation, staging and save failures and cleans up the stage", async () => {
    const failGenerate = deps({
      generate: vi.fn(async () => {
        throw new Error("bad font");
      }),
    });
    const r1 = await runSaveFlow(req(), failGenerate.deps);
    expect(r1.status).toBe("error");
    expect(failGenerate.deps.toast).toHaveBeenCalledWith("保存失败：bad font", "error");
    expect(failGenerate.deps.logError).toHaveBeenCalled();

    const failStage = deps({
      stage: vi.fn(async () => {
        throw new Error("HTTP 500");
      }),
    });
    expect((await runSaveFlow(req(), failStage.deps)).status).toBe("error");

    const failSave = deps({
      saveEditedPDF: vi.fn(async () => {
        throw new Error("disk full");
      }),
    });
    const r3 = await runSaveFlow(req(), failSave.deps);
    expect(r3.status).toBe("error");
    expect(failSave.deps.discardStaged).toHaveBeenCalledWith("stage-1");
    expect(failSave.deps.openSaved).not.toHaveBeenCalled();
    expect(failSave.deps.logError).toHaveBeenCalledWith("save edit failed: disk full");
  });

  it("keeps success when auto-opening the saved file fails", async () => {
    const { deps: d } = deps({
      openSaved: vi.fn(async () => {
        throw new Error("cannot reopen");
      }),
    });
    const res = await runSaveFlow(req(), d);
    expect(res.status).toBe("saved");
    expect(d.toast).toHaveBeenCalledWith("已保存，但无法自动打开：cannot reopen", "error");
  });

  it("rejects empty page lists before generating", async () => {
    const { deps: d } = deps();
    const res = await runSaveFlow(req({ pages: [] }), d);
    expect(res.status).toBe("error");
    expect(d.generate).not.toHaveBeenCalled();
    expect(d.toast).toHaveBeenCalledWith("至少保留一页", "error");
  });
});

describe("extract flow", () => {
  it("extracts selected pages without clearing the editing state or auto-opening", async () => {
    const { deps: d, order } = deps();
    const res = await runExtractFlow(req({ pages: [pages[1]!], objects: [] }), d);
    expect(res.status).toBe("saved");
    expect(order).toEqual(["generate:extract:false", "stage", "saveDialog"]);
    expect(d.saveEditedPDF).toHaveBeenCalledWith(
      "stage-1",
      "book-提取.pdf",
      "extract",
      ["/tmp/book.pdf", "/tmp/external.pdf"],
    );
    expect(d.openSaved).not.toHaveBeenCalled();
    expect(d.toast).toHaveBeenCalledWith(
      "已提取 1 页",
      "info",
      expect.objectContaining({ label: "打开" }),
    );
  });
});

describe("unsaved guard", () => {
  it("proceeds immediately when clean", async () => {
    const choose = vi.fn(async () => "cancel" as const);
    const save = vi.fn(async () => false);
    expect(await resolveUnsavedGuard(false, choose, save)).toBe(true);
    expect(choose).not.toHaveBeenCalled();
  });

  it("returns save result for save, true for discard, false for cancel", async () => {
    expect(await resolveUnsavedGuard(true, async () => "save", async () => true)).toBe(true);
    expect(await resolveUnsavedGuard(true, async () => "save", async () => false)).toBe(false);
    expect(await resolveUnsavedGuard(true, async () => "discard", async () => false)).toBe(true);
    expect(await resolveUnsavedGuard(true, async () => "cancel", async () => true)).toBe(false);
  });
});
