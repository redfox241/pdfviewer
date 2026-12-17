import * as pdfjsLib from "pdfjs-dist";
import { clamp, normRot, uid, type DocInfo, type ZoomMode } from "./model";
import { History } from "./history";
import {
  bringObjectToFront,
  canonicalPointToDisplay,
  canonicalRectToDisplay,
  clampObject,
  createBlankPage,
  createDefaultPage,
  createTextObject,
  deletePages,
  displayPointToCanonical,
  duplicatePages,
  extractPages,
  insertionIndex,
  insertPages,
  MIN_OBJECT_PT,
  moveObject,
  movePage,
  nudgeObject,
  pageDisplaySize,
  rotatePages,
  selectPageIds,
  sendObjectToBack,
  totalPageRotation,
} from "./editcore";
import { computeTextLayout } from "./textlayout";
import { normalizeSourceLines } from "./sourceText";
import { cssTextFont, measureFontSpec } from "./textfont";
import type {
  EditAsset,
  EditObject,
  EditPage,
  EditSnapshot,
  EditTool,
  SignatureObject,
  TextObject,
  ImageObject,
  RawSourceTextLine,
  SourceTextLine,
  WhiteoutObject,
} from "./edit-types";

const MIN_SCALE = 1 / 3;
const MAX_SCALE = 20 / 3;
const SIDE_PAD = 32;

const PDFJS_OPTS = {
  rangeChunkSize: 65536,
  cMapUrl: "cmaps/",
  cMapPacked: true,
  standardFontDataUrl: "standard_fonts/",
  isEvalSupported: false,
  enableScripting: false,
  enableXfa: false,
};

export interface EditorEvents {
  onReady(pages: number): void;
  onPageChange(page: number): void;
  onZoomChange(scale: number, mode: ZoomMode): void;
  onDirtyChange(dirty: boolean): void;
  onSelectionChange(selected: EditObject | null): void;
  onToolChange(tool: EditTool): void;
  onPagesChange(): void;
  onToast(message: string, kind?: "info" | "error"): void;
  requestImage(): Promise<string | null>;
  requestSignature(): Promise<string | null>;
}

interface PageView {
  page: EditPage;
  el: HTMLDivElement;
  canvas: HTMLCanvasElement;
  layer: HTMLDivElement;
  sourceLayer: HTMLDivElement;
  renderedScale: number;
  renderedRot: number;
  renderGen: number;
  renderTask: { cancel?: () => void } | null;
}

interface TextEditState {
  objectId: string;
  element: HTMLElement;
  before: EditSnapshot;
  inputHandler: () => void;
  blurHandler: () => void;
  keyHandler: (e: KeyboardEvent) => void;
}

interface PointerOp {
  kind: "drag" | "resize" | "rotate";
  pageId: string;
  objectId: string;
  startClient: { x: number; y: number };
  startCanonical: { x: number; y: number };
  startObj: EditObject;
  handle?: string;
  startAngle?: number;
  before: EditSnapshot;
  moved: boolean;
}

export class Editor {
  readonly scroller: HTMLElement;
  private pagesEl: HTMLElement;
  private events: EditorEvents;
  private loadingTask: any = null;
  private pdf: any = null;
  private info: DocInfo | null = null;
  private sourceWorker: Worker | null = null;
  private sourcePending = new Map<
    number,
    { resolve: (lines: RawSourceTextLine[]) => void; reject: (e: Error) => void }
  >();
  private sourceLines = new Map<number, SourceTextLine[]>();
  private sourceLoading = new Set<number>();
  private sourceReqId = 0;
  private pages: EditPage[] = [];
  private objects: EditObject[] = [];
  private assets = new Map<string, EditAsset>();
  private externalPdfs = new Map<string, { info: DocInfo; pdf: any; sizes: { baseWidth: number; baseHeight: number; baseRotation: number }[] }>();
  private pageViews = new Map<string, PageView>();
  private visible = new Set<string>();
  private observer: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private history = new History(100);
  private scale = 1;
  private zoomMode: ZoomMode = "fit-width";
  private currentPage = 1;
  private tool: EditTool = "select";
  private selectedPageIds: string[] = [];
  private selectedObjectId: string | null = null;
  private dirty = false;
  private anchorPageId: string | null = null;
  private textEdit: TextEditState | null = null;
  private pointerOp: PointerOp | null = null;
  private scaleTimer = 0;
  private renderTimer = 0;
  private thumbGen = 0;
  private ready = false;
  private advancedFeatures: string[] | null = null;
  private fontReady: Promise<void> | null = null;
  private measureCanvas: HTMLCanvasElement;
  private measureCtx: CanvasRenderingContext2D | null;
  private objectEls = new Map<string, HTMLElement>();

  constructor(scroller: HTMLElement, events: EditorEvents) {
    this.scroller = scroller;
    this.events = events;
    this.pagesEl = document.createElement("div");
    this.pagesEl.className = "edit-pages pages";
    this.scroller.append(this.pagesEl);
    this.scroller.dataset.editTool = "select";
    this.measureCanvas = document.createElement("canvas");
    this.measureCtx = this.measureCanvas.getContext("2d");

    this.pagesEl.addEventListener("pointerdown", this.onPointerDown);
    this.pagesEl.addEventListener("dblclick", this.onDoubleClick);
    this.pagesEl.addEventListener("contextmenu", this.onContextMenu);
    this.scroller.addEventListener("scroll", this.onScroll, { passive: true });
    this.scroller.addEventListener("wheel", this.onWheel, { passive: false });
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerCancel);
    this.resizeObserver = new ResizeObserver(() => this.onResize());
    this.resizeObserver.observe(this.scroller);
  }

  // ---------------------------------------------------------------- loading

  getPdfPageSize(page: any): { baseWidth: number; baseHeight: number; baseRotation: number } {
    const vp = page.getViewport({ scale: 1, rotation: 0 });
    return {
      baseWidth: vp.width,
      baseHeight: vp.height,
      baseRotation: normRot(page.rotate ?? 0),
    };
  }

  async open(info: DocInfo): Promise<void> {
    this.reset();
    this.info = info;
    this.fontReady = this.loadFont();
    try {
      this.loadingTask = pdfjsLib.getDocument({ url: info.url, ...PDFJS_OPTS } as any);
      this.pdf = await this.loadingTask.promise;
    } catch (e) {
      const name = (e as { name?: string })?.name ?? "";
      if (name === "PasswordException" || /password|encrypt/i.test(String((e as Error)?.message ?? ""))) {
        throw new Error("暂不支持加密 PDF 的编辑");
      }
      throw e;
    }
    const num = this.pdf.numPages as number;
    if (!num) throw new Error("文档没有页面");
    const sizes: { baseWidth: number; baseHeight: number; baseRotation: number }[] = new Array(num);
    let next = 1;
    const worker = async () => {
      while (next <= num) {
        const n = next++;
        const p = await this.pdf.getPage(n);
        sizes[n - 1] = this.getPdfPageSize(p);
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, num) }, () => worker()));
    this.pages = sizes.map((size, i) =>
      createDefaultPage(uid(), "original", i, size),
    );
    this.objects = [];
    this.assets.clear();
    this.externalPdfs.clear();
    this.advancedFeatures = null;
    this.history.clear();
    this.dirty = false;
    this.selectedPageIds = [];
    this.selectedObjectId = null;
    this.currentPage = 1;
    this.scale = this.computeFit("fit-width");
    this.zoomMode = "fit-width";
    this.cancelTextEdit(false);
    this.buildPages();
    this.applyLayout();
    await this.fontReady.catch(() => undefined);
    this.ready = true;
    this.events.onDirtyChange(false);
    this.events.onSelectionChange(null);
    this.events.onToolChange(this.tool);
    this.events.onPagesChange();
    requestAnimationFrame(() => {
      if (!this.ready) return;
      this.renderVisibleNow();
      this.events.onReady(this.pages.length);
      this.events.onPageChange(this.currentPage);
      this.events.onZoomChange(this.scale, this.zoomMode);
      this.updateThumbSelection();
    });
  }

  private async loadFont(): Promise<void> {
    try {
      const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
      if (!fonts) return;
      const face = new FontFace("PDFEditNoto", "url(/fonts/NotoSansSC-Regular.ttf)");
      await face.load();
      fonts.add(face);
    } catch {
      // Fall back to system fonts for measurement if loading fails.
    }
  }

  private disposeSourceWorker(): void {
    this.sourceWorker?.terminate();
    this.sourceWorker = null;
    for (const pending of this.sourcePending.values()) {
      pending.reject(new Error("文字提取已中止"));
    }
    this.sourcePending.clear();
    this.sourceLoading.clear();
    this.sourceLines.clear();
    this.info = null;
  }

  private reset(): void {
    this.ready = false;
    this.disposeSourceWorker();
    window.clearTimeout(this.scaleTimer);
    window.clearTimeout(this.renderTimer);
    this.observer?.disconnect();
    this.observer = null;
    for (const pv of this.pageViews.values()) {
      pv.renderGen++;
      pv.renderTask?.cancel?.();
    }
    this.pageViews.clear();
    this.pagesEl.innerHTML = "";
    this.cancelTextEdit(false);
    this.pointerOp = null;
    this.objectEls.clear();
    this.pdf?.destroy?.();
    this.pdf = null;
    for (const ext of this.externalPdfs.values()) ext.pdf?.destroy?.();
    this.externalPdfs.clear();
    this.loadingTask = null;
    this.pages = [];
    this.objects = [];
    this.assets.clear();
    this.selectedPageIds = [];
    this.selectedObjectId = null;
    this.history.clear();
    this.dirty = false;
  }

  destroy(): void {
    this.thumbGen++;
    this.thumbHost = null;
    this.reset();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.pagesEl.remove();
  }

  // ---------------------------------------------------------------- state

  private cloneSnapshot(snap: EditSnapshot): EditSnapshot {
    return {
      pages: snap.pages.map((p) => ({ ...p })),
      objects: snap.objects.map((o) => ({ ...o })),
    };
  }

  private snapshot(): EditSnapshot {
    return this.cloneSnapshot({ pages: this.pages, objects: this.objects });
  }

  private applySnapshot(snap: EditSnapshot): void {
    const prevPages = JSON.stringify(this.pages);
    this.pages = snap.pages.map((p) => ({ ...p }));
    this.objects = snap.objects.map((o) => ({ ...o }));
    this.syncSelectionAfterSnapshot();
    const pagesChanged = JSON.stringify(this.pages) !== prevPages;
    if (pagesChanged) {
      this.buildPages();
      this.applyLayout();
      this.events.onPagesChange();
    }
    this.renderObjectsAll();
    this.updateThumbSelection();
    this.emitSelection();
    this.scrollPageIntoViewIfNeeded();
  }

  private syncSelectionAfterSnapshot(): void {
    const pageIds = new Set(this.pages.map((p) => p.id));
    this.selectedPageIds = this.selectedPageIds.filter((id) => pageIds.has(id));
    if (this.selectedObjectId && !this.objects.some((o) => o.id === this.selectedObjectId)) {
      this.selectedObjectId = null;
    }
    this.currentPage = clamp(this.currentPage, 1, Math.max(1, this.pages.length));
  }

  private scrollPageIntoViewIfNeeded(): void {
    const page = this.pages[this.currentPage - 1];
    if (!page) return;
    const pv = this.pageViews.get(page.id);
    if (!pv) return;
    // If the current page was removed/replaced, scroll to the clamped page.
    if (!this.isPageVisible(pv)) this.scrollToPageElement(pv);
  }

  private isPageVisible(pv: PageView): boolean {
    const r = pv.el.getBoundingClientRect();
    const host = this.scroller.getBoundingClientRect();
    return r.bottom > host.top && r.top < host.bottom;
  }

  private commit(mutator: (snap: EditSnapshot) => EditSnapshot): boolean {
    const before = this.snapshot();
    const after = mutator(this.cloneSnapshot(before));
    if (JSON.stringify(before) === JSON.stringify(after)) return false;
    this.pushHistory(before, after);
    return true;
  }

  private pushHistory(before: EditSnapshot, after: EditSnapshot): void {
    const b = this.cloneSnapshot(before);
    const a = this.cloneSnapshot(after);
    this.history.push({
      do: () => this.applySnapshot(this.cloneSnapshot(a)),
      undo: () => this.applySnapshot(this.cloneSnapshot(b)),
    });
    this.setDirty(true);
    this.emitSelection();
  }

  private setDirty(value: boolean): void {
    if (this.dirty === value) return;
    this.dirty = value;
    this.events.onDirtyChange(value);
  }

  isDirty(): boolean {
    return this.dirty;
  }

  markSaved(): void {
    this.setDirty(false);
  }

  isReady(): boolean {
    return this.ready;
  }

  getPages(): number {
    return this.pages.length;
  }

  getCurrentPage(): number {
    return this.currentPage;
  }

  getScale(): number {
    return this.scale;
  }

  getZoomMode(): ZoomMode {
    return this.zoomMode;
  }

  canUndo(): boolean {
    return this.history.canUndo;
  }

  canRedo(): boolean {
    return this.history.canRedo;
  }

  undo(): void {
    this.commitTextEdit();
    if (!this.history.undo()) return;
    this.setDirty(true);
  }

  redo(): void {
    this.commitTextEdit();
    if (!this.history.redo()) return;
    this.setDirty(true);
  }

  /** Commits an in-progress inline text edit so snapshots and guards see it. */
  commitTextEdit(): void {
    if (!this.textEdit) return;
    const element = this.textEdit.element;
    this.finishTextEdit();
    element.blur();
  }

  getTool(): EditTool {
    return this.tool;
  }

  setTool(tool: EditTool): void {
    if (this.textEdit) this.cancelTextEdit(true);
    const prev = this.tool;
    this.tool = tool;
    this.scroller.dataset.editTool = tool;
    this.events.onToolChange(tool);
    if (tool !== "select") this.selectObject(null);
    if (tool === "source") {
      this.loadVisibleSourceLines();
      this.renderSourceOverlaysAll();
    } else if (prev === "source") {
      this.renderSourceOverlaysAll();
    }
  }

  getSnapshot(): EditSnapshot {
    this.commitTextEdit();
    return this.snapshot();
  }

  getSelectedPageIds(): string[] {
    return [...this.selectedPageIds];
  }

  setSelectedPageIds(ids: string[]): void {
    const valid = new Set(this.pages.map((p) => p.id));
    this.selectedPageIds = ids.filter((id) => valid.has(id));
    this.updateThumbSelection();
  }

  getAssetsRecord(): Record<string, EditAsset> {
    const out: Record<string, EditAsset> = {};
    for (const [id, asset] of this.assets) {
      out[id] = { ...asset };
    }
    return out;
  }

  getExternalSourcesRecord(): Record<string, { url: string }> {
    const out: Record<string, { url: string }> = {};
    for (const [key, ext] of this.externalPdfs) out[key] = { url: ext.info.url };
    return out;
  }

  getExternalSourcePaths(): string[] {
    return [...this.externalPdfs.values()].map((ext) => ext.info.path).filter(Boolean);
  }

  getExtractSnapshot(): EditSnapshot | null {
    if (!this.selectedPageIds.length) return null;
    try {
      this.commitTextEdit();
      return extractPages(this.snapshot(), this.selectedPageIds);
    } catch {
      return null;
    }
  }

  getSelectedObject(): EditObject | null {
    if (!this.selectedObjectId) return null;
    return this.objects.find((o) => o.id === this.selectedObjectId) ?? null;
  }

  private emitSelection(): void {
    const obj = this.getSelectedObject();
    this.events.onSelectionChange(obj ? { ...obj } : null);
  }

  private selectObject(id: string | null): void {
    if (this.selectedObjectId === id) return;
    this.selectedObjectId = id;
    if (id) {
      const obj = this.findObject(id);
      if (obj) {
        this.selectedPageIds = [obj.pageId];
        this.anchorPageId = obj.pageId;
        this.updateThumbSelection();
      }
    }
    this.renderObjectsAll();
    this.emitSelection();
  }

  // ---------------------------------------------------------------- layout

  private computeFit(mode: "fit-width" | "fit-page"): number {
    if (!this.pages.length) return 1;
    const availW = Math.max(200, this.scroller.clientWidth - SIDE_PAD * 2);
    const availH = Math.max(200, this.scroller.clientHeight - 40);
    let maxW = 1;
    let maxH = 1;
    for (const p of this.pages) {
      const s = pageDisplaySize(p);
      maxW = Math.max(maxW, s.width);
      maxH = Math.max(maxH, s.height);
    }
    let scale = availW / maxW;
    if (mode === "fit-page") scale = Math.min(scale, availH / maxH);
    return clamp(scale, MIN_SCALE, MAX_SCALE);
  }

  private setScale(scale: number, mode: ZoomMode): void {
    this.scale = clamp(scale, MIN_SCALE, MAX_SCALE);
    this.zoomMode = mode;
    this.applyLayout();
    this.events.onZoomChange(this.scale, this.zoomMode);
    window.clearTimeout(this.renderTimer);
    window.clearTimeout(this.scaleTimer);
    this.scaleTimer = window.setTimeout(() => {
      this.renderVisibleNow(true);
    }, 140);
  }

  zoomBy(factor: number): void {
    this.setScale(this.scale * factor, "custom");
  }

  fitWidth(): void {
    this.setScale(this.computeFit("fit-width"), "fit-width");
  }

  fitPage(): void {
    this.setScale(this.computeFit("fit-page"), "fit-page");
  }

  actualSize(): void {
    this.setScale(4 / 3, "actual");
  }

  private onResize(): void {
    if (!this.ready || !this.pages.length) return;
    if (this.scroller.clientWidth < 2 || this.scroller.clientHeight < 2) return;
    if (this.zoomMode === "fit-width" || this.zoomMode === "fit-page") {
      window.clearTimeout(this.scaleTimer);
      this.scaleTimer = window.setTimeout(() => {
        if (this.zoomMode === "fit-width" || this.zoomMode === "fit-page") {
          this.setScale(this.computeFit(this.zoomMode), this.zoomMode);
        }
      }, 120);
    }
  }

  private onWheel = (e: WheelEvent): void => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const factor = Math.exp(-e.deltaY * 0.0025);
    this.setScale(this.scale * factor, "custom");
  };

  private applyLayout(): void {
    let maxW = 0;
    for (const pv of this.pageViews.values()) {
      const size = pageDisplaySize(pv.page);
      const w = size.width * this.scale;
      const h = size.height * this.scale;
      maxW = Math.max(maxW, w);
      pv.el.style.width = `${w}px`;
      pv.el.style.height = `${h}px`;
    }
    this.pagesEl.style.width = `${Math.ceil(maxW + SIDE_PAD * 2)}px`;
    this.renderObjectsAll();
    this.renderSourceOverlaysAll();
  }

  private buildPages(): void {
    this.observer?.disconnect();
    this.observer = null;
    for (const pv of this.pageViews.values()) {
      pv.renderGen++;
      pv.renderTask?.cancel?.();
    }
    this.pageViews.clear();
    this.visible.clear();
    this.objectEls.clear();
    this.pagesEl.innerHTML = "";

    this.pages.forEach((page, index) => {
      const el = document.createElement("div");
      el.className = "edit-page page";
      el.dataset.pageId = page.id;
      el.dataset.index = String(index);

      const canvas = document.createElement("canvas");
      canvas.className = "edit-page-canvas page-canvas";
      const layer = document.createElement("div");
      layer.className = "edit-object-layer";
      const sourceLayer = document.createElement("div");
      sourceLayer.className = "edit-source-layer";
      el.append(canvas, layer, sourceLayer);
      this.pagesEl.append(el);

      const pv: PageView = {
        page,
        el,
        canvas,
        layer,
        sourceLayer,
        renderedScale: 0,
        renderedRot: -1,
        renderGen: 0,
        renderTask: null,
      };
      this.pageViews.set(page.id, pv);
    });

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.pageId ?? "";
          if (!id) continue;
          if (entry.isIntersecting) {
            this.visible.add(id);
            const pv = this.pageViews.get(id);
            if (pv) {
              void this.renderPage(pv);
              this.renderObjectsForPage(pv);
              this.renderSourceOverlaysForPage(pv);
            }
          } else {
            this.visible.delete(id);
          }
        }
      },
      { root: this.scroller, rootMargin: "120% 0px" },
    );
    for (const pv of this.pageViews.values()) this.observer.observe(pv.el);
    this.renderVisibleNow();
    this.renderSourceOverlaysAll();
  }

  private renderVisibleNow(force = false): void {
    for (const id of this.visible) {
      const pv = this.pageViews.get(id);
      if (pv) void this.renderPage(pv, force);
    }
  }

  private async getSourcePage(page: EditPage): Promise<any> {
    if (page.kind === "external") {
      const ext = this.externalPdfs.get(page.sourceKey ?? "");
      if (!ext) throw new Error("外部 PDF 来源已失效");
      return ext.pdf.getPage(page.sourceIndex + 1);
    }
    if (!this.pdf) throw new Error("文档未加载");
    return this.pdf.getPage(page.sourceIndex + 1);
  }

  private async renderPage(pv: PageView, force = false): Promise<void> {
    const rot = totalPageRotation(pv.page);
    if (!force && pv.renderedScale === this.scale && pv.renderedRot === rot) return;
    pv.renderedScale = this.scale;
    pv.renderedRot = rot;
    const gen = ++pv.renderGen;
    pv.renderTask?.cancel?.();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = pageDisplaySize(pv.page);
    const canvas = pv.canvas;

    if (pv.page.kind === "blank") {
      canvas.width = Math.max(1, Math.floor(size.width * this.scale * dpr));
      canvas.height = Math.max(1, Math.floor(size.height * this.scale * dpr));
      const ctx = canvas.getContext("2d", { alpha: false });
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      return;
    }

    try {
      const page = await this.getSourcePage(pv.page);
      if (gen !== pv.renderGen) return;
      const vp = page.getViewport({ scale: this.scale * dpr, rotation: rot });
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const task = page.render({ canvasContext: ctx, viewport: vp });
      pv.renderTask = task;
      await task.promise;
    } catch {
      // Ignore cancelled render tasks; a later scale/rotation pass will retry.
    }
  }

  // ---------------------------------------------------------------- objects

  private measureFor(
    obj: Pick<TextObject, "fontFamily" | "fontStyle" | "text">,
    text: string,
    fontSize: number,
  ): number {
    if (!this.measureCtx) return text.length * fontSize * 0.5;
    this.measureCtx.font = measureFontSpec(obj, fontSize);
    return this.measureCtx.measureText(text).width;
  }

  private textLayout(obj: TextObject, page: EditPage) {
    const widthPt = Math.max(1, obj.w * page.baseWidth);
    return computeTextLayout(obj.text, {
      fontSize: obj.fontSize,
      lineHeight: obj.lineHeight,
      maxWidth: widthPt,
      measure: (text, size) => this.measureFor(obj, text, size),
    });
  }

  private syncTextHeight(obj: TextObject, page: EditPage): TextObject {
    const layout = this.textLayout(obj, page);
    const h = clamp(layout.height / Math.max(1, page.baseHeight), 0.015, 1);
    return clampObject({ ...obj, h }, page);
  }

  private renderObjectsAll(): void {
    for (const pv of this.pageViews.values()) {
      this.renderObjectsForPage(pv);
    }
  }

  private renderObjectsForPage(pv: PageView): void {
    if (!this.pageViews.has(pv.page.id)) return;
    pv.layer.innerHTML = "";
    const list = this.objects.filter((o) => o.pageId === pv.page.id);
    const rot = totalPageRotation(pv.page);
    const size = pageDisplaySize(pv.page);
    const cssW = size.width * this.scale;
    const cssH = size.height * this.scale;
    for (const obj of list) {
      if (obj.kind === "text" && obj.replaceOriginal) {
        const disp = canonicalRectToDisplay(obj.replaceOriginal, rot);
        const mask = document.createElement("div");
        mask.className = "edit-redact-mask";
        mask.style.left = `${disp.x * cssW}px`;
        mask.style.top = `${disp.y * cssH}px`;
        mask.style.width = `${disp.w * cssW}px`;
        mask.style.height = `${disp.h * cssH}px`;
        pv.layer.append(mask);
      }
    }
    for (const obj of list) {
      const el = this.buildObjectElement(obj, pv.page);
      this.objectEls.set(obj.id, el);
      pv.layer.append(el);
    }
  }

  private buildObjectElement(obj: EditObject, page: EditPage): HTMLElement {
    const el = document.createElement("div");
    el.className = `edit-obj edit-obj-${obj.kind}`;
    el.dataset.id = obj.id;
    if (obj.id === this.selectedObjectId) el.classList.add("selected");

    if (obj.kind === "text") {
      const content = document.createElement("div");
      content.className = "edit-obj-content edit-obj-text-content";
      content.dataset.role = "text";
      const layout = this.textLayout(obj, page);
      content.textContent = layout.lines.join("\n");
      const cssFont = cssTextFont(obj);
      content.style.fontSize = `${obj.fontSize * this.scale}px`;
      content.style.lineHeight = String(obj.lineHeight);
      content.style.color = obj.color;
      content.style.textAlign = obj.align;
      content.style.fontFamily = cssFont.fontFamily;
      content.style.fontWeight = cssFont.fontWeight;
      content.style.fontStyle = cssFont.fontStyle;
      el.append(content);
    } else if (obj.kind === "image" || obj.kind === "signature") {
      const asset = this.assets.get(obj.assetId);
      const img = document.createElement("img");
      img.className = "edit-obj-content";
      img.draggable = false;
      if (asset) img.src = `data:${asset.mime};base64,${asset.base64}`;
      el.append(img);
    } else {
      const block = document.createElement("div");
      block.className = "edit-obj-content edit-whiteout";
      block.style.background = obj.color;
      el.append(block);
    }

    if (obj.id === this.selectedObjectId) {
      const handles = document.createElement("div");
      handles.className = "edit-handles";
      for (const h of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) {
        const span = document.createElement("span");
        span.className = `edit-handle handle-${h}`;
        span.dataset.handle = h;
        handles.append(span);
      }
      const rot = document.createElement("span");
      rot.className = "edit-handle handle-rot";
      rot.dataset.handle = "rot";
      handles.append(rot);
      el.append(handles);
    }

    this.positionObjectElement(el, obj, page);
    return el;
  }

  private positionObjectElement(el: HTMLElement, obj: EditObject, page: EditPage): void {
    const rot = totalPageRotation(page);
    const size = pageDisplaySize(page);
    const cssW = size.width * this.scale;
    const cssH = size.height * this.scale;
    const center = canonicalPointToDisplay(
      { x: obj.x + obj.w / 2, y: obj.y + obj.h / 2 },
      rot,
    );
    const wCss = obj.w * page.baseWidth * this.scale;
    const hCss = obj.h * page.baseHeight * this.scale;
    el.style.left = `${center.x * cssW}px`;
    el.style.top = `${center.y * cssH}px`;
    el.style.width = `${wCss}px`;
    el.style.height = `${hCss}px`;
    el.style.transform = `translate(-50%, -50%) rotate(${normRot(obj.rotation + rot)}deg)`;
  }

  private updateObjectElement(obj: EditObject): void {
    const page = this.pages.find((p) => p.id === obj.pageId);
    const el = this.objectEls.get(obj.id);
    if (!page || !el) return;
    this.positionObjectElement(el, obj, page);
    if (obj.kind === "text") {
      const content = el.querySelector<HTMLElement>(".edit-obj-text-content");
      if (content) {
        const layout = this.textLayout(obj, page);
        if (document.activeElement !== content) content.textContent = layout.lines.join("\n");
        const cssFont = cssTextFont(obj);
        content.style.fontSize = `${obj.fontSize * this.scale}px`;
        content.style.lineHeight = String(obj.lineHeight);
        content.style.color = obj.color;
        content.style.textAlign = obj.align;
        content.style.fontFamily = cssFont.fontFamily;
        content.style.fontWeight = cssFont.fontWeight;
        content.style.fontStyle = cssFont.fontStyle;
      }
    } else if (obj.kind === "whiteout") {
      const block = el.querySelector<HTMLElement>(".edit-whiteout");
      if (block) block.style.background = obj.color;
    }
  }

  private findObject(id: string): EditObject | undefined {
    return this.objects.find((o) => o.id === id);
  }

  // ---------------------------------------------------------------- pointer

  private pageViewFromEvent(target: EventTarget | null): { pv: PageView; el: HTMLElement } | null {
    const el = (target as HTMLElement | null)?.closest?.(".edit-page") as HTMLElement | null;
    if (!el) return null;
    const id = el.dataset.pageId ?? "";
    const pv = this.pageViews.get(id);
    return pv ? { pv, el } : null;
  }

  private clientToCanonical(clientX: number, clientY: number, pv: PageView): { x: number; y: number } {
    const r = pv.el.getBoundingClientRect();
    const disp = {
      x: clamp((clientX - r.left) / Math.max(1, r.width), 0, 1),
      y: clamp((clientY - r.top) / Math.max(1, r.height), 0, 1),
    };
    return displayPointToCanonical(disp, totalPageRotation(pv.page));
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (!this.ready || e.button !== 0) return;
    if (this.textEdit) {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".edit-obj-text-content[contenteditable='true']")) return;
      this.cancelTextEdit(true);
    }
    const hit = this.pageViewFromEvent(e.target);
    if (!hit) return;
    const { pv } = hit;
    const target = e.target as HTMLElement;
    const handleEl = target.closest<HTMLElement>(".edit-handle");
    const objEl = target.closest<HTMLElement>(".edit-obj");

    if (this.tool === "select") {
      if (handleEl && this.selectedObjectId) {
        const obj = this.findObject(this.selectedObjectId);
        if (!obj || obj.pageId !== pv.page.id) return;
        e.preventDefault();
        const canonical = this.clientToCanonical(e.clientX, e.clientY, pv);
        const handle = handleEl.dataset.handle ?? "";
        const centerP = {
          x: (obj.x + obj.w / 2) * pv.page.baseWidth,
          y: (obj.y + obj.h / 2) * pv.page.baseHeight,
        };
        const curP = { x: canonical.x * pv.page.baseWidth, y: canonical.y * pv.page.baseHeight };
        this.pointerOp = {
          kind: handle === "rot" ? "rotate" : "resize",
          pageId: pv.page.id,
          objectId: obj.id,
          startClient: { x: e.clientX, y: e.clientY },
          startCanonical: canonical,
          startObj: { ...obj },
          handle,
          startAngle: Math.atan2(curP.y - centerP.y, curP.x - centerP.x),
          before: this.snapshot(),
          moved: false,
        };
        return;
      }
      if (objEl) {
        const id = objEl.dataset.id ?? "";
        const obj = this.findObject(id);
        if (!obj || obj.pageId !== pv.page.id) return;
        e.preventDefault();
        if (this.selectedObjectId !== id) this.selectObject(id);
        const canonical = this.clientToCanonical(e.clientX, e.clientY, pv);
        this.pointerOp = {
          kind: "drag",
          pageId: pv.page.id,
          objectId: id,
          startClient: { x: e.clientX, y: e.clientY },
          startCanonical: canonical,
          startObj: { ...obj },
          before: this.snapshot(),
          moved: false,
        };
        return;
      }
      // Click on page background deselects object and selects the page.
      this.selectObject(null);
      this.selectedPageIds = [pv.page.id];
      this.anchorPageId = pv.page.id;
      this.updateThumbSelection();
      return;
    }

    // Creation tools: click a page to place an object.
    e.preventDefault();
    const canonical = this.clientToCanonical(e.clientX, e.clientY, pv);
    void this.placeObjectAt(pv, canonical);
  };

  private onPointerMove = (e: PointerEvent): void => {
    const op = this.pointerOp;
    if (!op) return;
    const pv = this.pageViews.get(op.pageId);
    if (!pv) return;
    const obj = this.findObject(op.objectId);
    if (!obj) return;
    const current = this.clientToCanonical(e.clientX, e.clientY, pv);
    const moved =
      Math.abs(e.clientX - op.startClient.x) > 2 || Math.abs(e.clientY - op.startClient.y) > 2;
    if (moved) op.moved = true;

    if (op.kind === "drag") {
      const next = moveObject(
        op.startObj,
        current.x - op.startCanonical.x,
        current.y - op.startCanonical.y,
        pv.page,
      );
      Object.assign(obj, next);
      this.updateObjectElement(obj);
      return;
    }
    if (op.kind === "rotate") {
      const centerP = {
        x: (op.startObj.x + op.startObj.w / 2) * pv.page.baseWidth,
        y: (op.startObj.y + op.startObj.h / 2) * pv.page.baseHeight,
      };
      const curP = { x: current.x * pv.page.baseWidth, y: current.y * pv.page.baseHeight };
      const angle = Math.atan2(curP.y - centerP.y, curP.x - centerP.x);
      let deg = op.startObj.rotation + ((angle - (op.startAngle ?? 0)) * 180) / Math.PI;
      if (e.shiftKey) deg = Math.round(deg / 15) * 15;
      Object.assign(obj, { rotation: normRot(deg) });
      this.updateObjectElement(obj);
      return;
    }
    if (op.kind === "resize") {
      const next = this.resizeObject(op.startObj, pv.page, op.handle ?? "se", op.startCanonical, current);
      Object.assign(obj, next);
      this.updateObjectElement(obj);
    }
  };

  private resizeObject(
    startObj: EditObject,
    page: EditPage,
    handle: string,
    startCanonical: { x: number; y: number },
    current: { x: number; y: number },
  ): EditObject {
    const W = Math.max(1, page.baseWidth);
    const H = Math.max(1, page.baseHeight);
    const startP = { x: startCanonical.x * W, y: startCanonical.y * H };
    const curP = { x: current.x * W, y: current.y * H };
    const dx = curP.x - startP.x;
    const dy = curP.y - startP.y;
    const theta = (normRot(startObj.rotation) * Math.PI) / 180;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    const u = dx * cos + dy * sin;
    const v = -dx * sin + dy * cos;
    const Wp = startObj.w * W;
    const Hp = startObj.h * H;
    let left = -Wp / 2;
    let right = Wp / 2;
    let top = -Hp / 2;
    let bottom = Hp / 2;
    if (handle.includes("e")) right += u;
    if (handle.includes("w")) left += u;
    if (handle.includes("s")) bottom += v;
    if (handle.includes("n")) top += v;
    const min = MIN_OBJECT_PT;
    if (right - left < min) {
      if (handle.includes("w")) left = right - min;
      else right = left + min;
    }
    if (bottom - top < min) {
      if (handle.includes("n")) top = bottom - min;
      else bottom = top + min;
    }
    const newWp = right - left;
    const newHp = bottom - top;
    const localCx = (left + right) / 2;
    const localCy = (top + bottom) / 2;
    const worldDx = cos * localCx - sin * localCy;
    const worldDy = sin * localCx + cos * localCy;
    const cx = (startObj.x + startObj.w / 2) * W + worldDx;
    const cy = (startObj.y + startObj.h / 2) * H + worldDy;
    let next: EditObject = {
      ...startObj,
      x: cx / W - newWp / W / 2,
      y: cy / H - newHp / H / 2,
      w: newWp / W,
      h: newHp / H,
    };
    if (next.kind === "text") {
      next = this.syncTextHeight({ ...next, y: startObj.y }, page);
    }
    return clampObject(next, page);
  }

  private onPointerUp = (): void => {
    const op = this.pointerOp;
    if (!op) return;
    this.pointerOp = null;
    if (!op.moved) return;
    const after = this.snapshot();
    this.pushHistory(op.before, after);
  };

  private onPointerCancel = (): void => {
    const op = this.pointerOp;
    if (!op) return;
    this.pointerOp = null;
    if (op.moved) this.applySnapshot(op.before);
  };

  private onDoubleClick = (e: MouseEvent): void => {
    const target = e.target as HTMLElement;
    const objEl = target.closest<HTMLElement>(".edit-obj-text");
    if (!objEl) return;
    const id = objEl.dataset.id ?? "";
    const obj = this.findObject(id);
    if (!obj || obj.kind !== "text") return;
    e.preventDefault();
    this.selectObject(id);
    this.beginTextEdit(id);
  };

  private onContextMenu = (e: MouseEvent): void => {
    const objEl = (e.target as HTMLElement).closest<HTMLElement>(".edit-obj");
    if (!objEl) return;
    const id = objEl.dataset.id ?? "";
    const obj = this.findObject(id);
    if (!obj) return;
    e.preventDefault();
    this.selectObject(id);
    const menu = document.createElement("div");
    menu.className = "edit-context-menu";
    menu.style.left = `${e.clientX}px`;
    menu.style.top = `${e.clientY}px`;
    const close = () => {
      menu.remove();
      document.removeEventListener("pointerdown", outside, true);
    };
    const outside = (ev: PointerEvent) => {
      if (!menu.contains(ev.target as Node)) close();
    };
    const item = (label: string, fn: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", () => {
        fn();
        close();
      });
      menu.append(b);
    };
    item("置顶", () => this.bringSelectedToFront());
    item("置底", () => this.bringSelectedToBack());
    item("删除", () => this.deleteSelectedObject());
    document.body.append(menu);
    document.addEventListener("pointerdown", outside, true);
  };

  // ---------------------------------------------------------------- text editing

  private beginTextEdit(objectId: string, selectAll = false): void {
    if (this.textEdit) this.cancelTextEdit(true);
    const obj = this.findObject(objectId);
    if (!obj || obj.kind !== "text") return;
    const el = this.objectEls.get(objectId);
    const content = el?.querySelector<HTMLElement>(".edit-obj-text-content");
    const page = this.pages.find((p) => p.id === obj.pageId);
    if (!el || !content || !page) return;
    const before = this.snapshot();
    content.contentEditable = "true";
    content.classList.add("editing");
    content.textContent = obj.text;
    content.focus();
    const range = document.createRange();
    range.selectNodeContents(content);
    if (!selectAll) range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);

    const inputHandler = () => {
      const text = content.innerText.replace(/\u00a0/g, " ");
      const current = this.findObject(objectId);
      if (!current || current.kind !== "text") return;
      if (current.text !== text) this.setDirty(true);
      current.text = text;
      const synced = this.syncTextHeight(current, page);
      current.h = synced.h;
      current.y = synced.y;
      this.updateObjectElement(current);
    };
    const blurHandler = () => this.finishTextEdit();
    const keyHandler = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        content.blur();
      } else if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        content.blur();
      }
    };
    content.addEventListener("input", inputHandler);
    content.addEventListener("blur", blurHandler);
    content.addEventListener("keydown", keyHandler);
    this.textEdit = { objectId, element: content, before, inputHandler, blurHandler, keyHandler };
  }

  private finishTextEdit(): void {
    const edit = this.textEdit;
    if (!edit) return;
    this.textEdit = null;
    edit.element.removeEventListener("input", edit.inputHandler);
    edit.element.removeEventListener("blur", edit.blurHandler);
    edit.element.removeEventListener("keydown", edit.keyHandler);
    edit.element.contentEditable = "false";
    edit.element.classList.remove("editing");
    const obj = this.findObject(edit.objectId);
    if (obj && obj.kind === "text") {
      obj.text = edit.element.innerText.replace(/\u00a0/g, " ");
      const page = this.pages.find((p) => p.id === obj.pageId);
      if (page) {
        const synced = this.syncTextHeight(obj, page);
        obj.h = synced.h;
        obj.y = synced.y;
      }
    }
    const after = this.snapshot();
    if (JSON.stringify(after) !== JSON.stringify(edit.before)) {
      this.pushHistory(edit.before, after);
    } else {
      this.renderObjectsAll();
    }
  }

  private cancelTextEdit(commit: boolean): void {
    if (!this.textEdit) return;
    if (commit) {
      this.finishTextEdit();
      return;
    }
    const edit = this.textEdit;
    this.textEdit = null;
    edit.element.removeEventListener("input", edit.inputHandler);
    edit.element.removeEventListener("blur", edit.blurHandler);
    edit.element.removeEventListener("keydown", edit.keyHandler);
    edit.element.contentEditable = "false";
    edit.element.classList.remove("editing");
    const original = edit.before.objects.find((o) => o.id === edit.objectId);
    const current = this.findObject(edit.objectId);
    if (original && current) {
      Object.assign(current, original);
      const el = this.objectEls.get(current.id);
      if (el?.isConnected) this.updateObjectElement(current);
    }
  }

  // ---------------------------------------------------------------- creation

  private async placeObjectAt(pv: PageView, point: { x: number; y: number }): Promise<void> {
    const page = pv.page;
    const tool = this.tool;
    try {
      if (tool === "text") {
        const obj = this.syncTextHeight(createTextObject(uid(), page, point), page);
        this.commit((s) => ({ ...s, objects: [...s.objects, obj] }));
        this.selectedPageIds = [page.id];
        this.setTool("select");
        this.selectObject(obj.id);
        return;
      }
      if (tool === "whiteout") {
        const w = clamp(120 / page.baseWidth, 0.03, 0.9);
        const h = clamp(40 / page.baseHeight, 0.02, 0.9);
        const obj: WhiteoutObject = clampObject(
          {
            id: uid(),
            pageId: page.id,
            kind: "whiteout",
            x: point.x - w / 2,
            y: point.y - h / 2,
            w,
            h,
            rotation: 0,
            color: "#ffffff",
          },
          page,
        );
        this.commit((s) => ({ ...s, objects: [...s.objects, obj] }));
        this.selectedPageIds = [page.id];
        this.setTool("select");
        this.selectObject(obj.id);
        return;
      }
      if (tool === "image" || tool === "signature") {
        const dataUrl =
          tool === "image" ? await this.events.requestImage() : await this.events.requestSignature();
        if (!dataUrl) return;
        const asset = await this.assetFromDataUrl(dataUrl);
        // Dialogs/decoding are async: make sure the document/page/tool are
        // still the same before inserting into the editor state.
        if (
          !this.ready ||
          this.tool !== tool ||
          !this.pages.includes(page) ||
          this.pageViews.get(page.id) !== pv ||
          pv.page !== page
        ) {
          return;
        }
        const assetId = uid();
        this.assets.set(assetId, asset);
        const pageSize = pageDisplaySize(page);
        let widthPt = clamp(asset.width * 0.75, 36, pageSize.width * 0.5);
        let heightPt = (widthPt * asset.height) / Math.max(1, asset.width);
        const maxHeight = pageSize.height * 0.5;
        if (heightPt > maxHeight) {
          heightPt = maxHeight;
          widthPt = (heightPt * asset.width) / Math.max(1, asset.height);
        }
        // Convert display points to canonical points (swap when page is rotated).
        const rot = totalPageRotation(page);
        const canonicalWidthPt = rot % 180 === 0 ? widthPt : heightPt;
        const canonicalHeightPt = rot % 180 === 0 ? heightPt : widthPt;
        const w = clamp(canonicalWidthPt / page.baseWidth, 0.02, 0.95);
        const h = clamp(canonicalHeightPt / page.baseHeight, 0.02, 0.95);
        const base: ImageObject | SignatureObject =
          tool === "image"
            ? {
                id: uid(),
                pageId: page.id,
                kind: "image",
                x: point.x - w / 2,
                y: point.y - h / 2,
                w,
                h,
                rotation: 0,
                assetId,
              }
            : {
                id: uid(),
                pageId: page.id,
                kind: "signature",
                x: point.x - w / 2,
                y: point.y - h / 2,
                w,
                h,
                rotation: 0,
                assetId,
              };
        const obj = clampObject(base, page);
        this.commit((s) => ({ ...s, objects: [...s.objects, obj] }));
        this.selectedPageIds = [page.id];
        this.setTool("select");
        this.selectObject(obj.id);
      }
    } catch (e) {
      this.events.onToast(e instanceof Error ? e.message : String(e), "error");
    }
  }

  private async assetFromDataUrl(dataUrl: string): Promise<EditAsset> {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl);
    if (!match) throw new Error("无法读取图片数据");
    let mime = match[1]!.toLowerCase();
    let base64 = match[2]!;
    let dims = await this.imageSize(dataUrl);
    if (mime !== "image/png" && mime !== "image/jpeg") {
      const img = await this.loadImage(dataUrl);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, img.naturalWidth || img.width);
      canvas.height = Math.max(1, img.naturalHeight || img.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("无法转换图片格式");
      ctx.drawImage(img, 0, 0);
      const converted = canvas.toDataURL("image/png");
      const data = converted.split(",")[1] ?? "";
      mime = "image/png";
      base64 = data;
      dims = { width: canvas.width, height: canvas.height };
    }
    return { mime: mime as "image/png" | "image/jpeg", base64, width: dims.width, height: dims.height };
  }

  private loadImage(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("无法读取图片"));
      img.src = src;
    });
  }

  private async imageSize(src: string): Promise<{ width: number; height: number }> {
    const img = await this.loadImage(src);
    return {
      width: img.naturalWidth || img.width || 100,
      height: img.naturalHeight || img.height || 100,
    };
  }

  // ---------------------------------------------------------------- object APIs

  deleteSelectedObject(): void {
    const id = this.selectedObjectId;
    if (!id) return;
    this.selectObject(null);
    this.commit((s) => ({ ...s, objects: s.objects.filter((o) => o.id !== id) }));
  }

  nudgeSelected(dxPt: number, dyPt: number, shift: boolean): boolean {
    const id = this.selectedObjectId;
    if (!id) return false;
    const obj = this.findObject(id);
    const page = obj ? this.pages.find((p) => p.id === obj.pageId) : null;
    if (!obj || !page) return false;
    const factor = shift ? 10 : 1;
    const next = nudgeObject(obj, dxPt * factor, dyPt * factor, page);
    this.commit((s) => ({
      ...s,
      objects: s.objects.map((o) => (o.id === id ? next : o)),
    }));
    return true;
  }

  bringSelectedToFront(): void {
    const id = this.selectedObjectId;
    if (!id) return;
    this.commit((s) => ({ ...s, objects: bringObjectToFront(s.objects, id) }));
  }

  bringSelectedToBack(): void {
    const id = this.selectedObjectId;
    if (!id) return;
    this.commit((s) => ({ ...s, objects: sendObjectToBack(s.objects, id) }));
  }

  updateSelectedTextProps(
    patch: Partial<
      Pick<TextObject, "fontSize" | "color" | "align" | "fontFamily" | "fontStyle">
    >,
  ): void {
    const id = this.selectedObjectId;
    const obj = id ? this.findObject(id) : null;
    if (!obj || obj.kind !== "text") return;
    const page = this.pages.find((p) => p.id === obj.pageId);
    if (!page) return;
    const updated = this.syncTextHeight({ ...obj, ...patch }, page);
    this.commit((s) => ({
      ...s,
      objects: s.objects.map((o) => (o.id === id ? updated : o)),
    }));
  }

  updateSelectedWhiteoutColor(color: string): void {
    const id = this.selectedObjectId;
    const obj = id ? this.findObject(id) : null;
    if (!obj || obj.kind !== "whiteout") return;
    const updated: WhiteoutObject = { ...obj, color };
    this.commit((s) => ({
      ...s,
      objects: s.objects.map((o) => (o.id === id ? updated : o)),
    }));
  }

  // ---------------------------------------------------------------- page APIs

  rotateSelectedPages(delta: number): void {
    if (!this.selectedPageIds.length) {
      const current = this.pages[this.currentPage - 1];
      if (current) this.selectedPageIds = [current.id];
    }
    if (!this.selectedPageIds.length) {
      this.events.onToast("请先选择页面", "error");
      return;
    }
    const ids = new Set(this.selectedPageIds);
    this.commit((s) => rotatePages(s, ids, delta));
  }

  deleteSelectedPages(): void {
    if (!this.selectedPageIds.length) {
      this.events.onToast("请先选择页面", "error");
      return;
    }
    try {
      const ids = new Set(this.selectedPageIds);
      const firstIndex = this.pages.findIndex((p) => ids.has(p.id));
      const remaining = this.pages.filter((p) => !ids.has(p.id));
      const next = deletePages(this.snapshot(), ids);
      if (!this.commit(() => next)) return;
      const newIndex = clamp(firstIndex, 0, remaining.length - 1);
      this.currentPage = newIndex + 1;
      this.selectedPageIds = remaining[newIndex] ? [remaining[newIndex]!.id] : [];
      this.updateThumbSelection();
      const pv = this.pageViews.get(remaining[newIndex]?.id ?? "");
      if (pv) this.scrollToPageElement(pv);
      this.events.onPageChange(this.currentPage);
    } catch (e) {
      this.events.onToast(e instanceof Error ? e.message : String(e), "error");
    }
  }

  duplicateSelectedPages(): void {
    if (!this.selectedPageIds.length) {
      this.events.onToast("请先选择页面", "error");
      return;
    }
    const ids = new Set(this.selectedPageIds);
    const newIds: string[] = [];
    const after = duplicatePages(this.snapshot(), ids, () => {
      const id = uid();
      newIds.push(id);
      return id;
    });
    this.commit(() => after);
    this.selectedPageIds = newIds;
    this.updateThumbSelection();
  }

  insertBlankPage(placement: "before" | "after" | "end" = "after"): void {
    const index = insertionIndex(this.pages, this.selectedPageIds, placement);
    const ref = this.pages[Math.max(0, Math.min(index - 1, this.pages.length - 1))] ?? null;
    const blank = createBlankPage(uid(), ref);
    this.commit((s) => insertPages(s, [blank], index));
    this.selectedPageIds = [blank.id];
    this.currentPage = clamp(index + 1, 1, this.pages.length);
    this.updateThumbSelection();
    const pv = this.pageViews.get(blank.id);
    if (pv) this.scrollToPageElement(pv);
    this.events.onPageChange(this.currentPage);
  }

  async createExternalSource(info: DocInfo): Promise<{ key: string; numPages: number }> {
    let pdf: any;
    try {
      pdf = await pdfjsLib.getDocument({ url: info.url, ...PDFJS_OPTS } as any).promise;
    } catch (e) {
      const name = (e as { name?: string })?.name ?? "";
      if (name === "PasswordException" || /password|encrypt/i.test(String((e as Error)?.message ?? ""))) {
        throw new Error("暂不支持插入加密 PDF 的页面");
      }
      throw e;
    }
    const num = pdf.numPages as number;
    const sizes: { baseWidth: number; baseHeight: number; baseRotation: number }[] = new Array(num);
    for (let i = 1; i <= num; i++) {
      const p = await pdf.getPage(i);
      sizes[i - 1] = this.getPdfPageSize(p);
    }
    const key = `ext-${uid()}`;
    this.externalPdfs.set(key, { info, pdf, sizes });
    return { key, numPages: num };
  }

  insertExternalPages(
    sourceKey: string,
    indices: number[],
    placement: "before" | "after" | "end" = "after",
  ): void {
    const ext = this.externalPdfs.get(sourceKey);
    if (!ext) throw new Error("外部 PDF 来源已失效");
    const pages: EditPage[] = indices.map((idx) =>
      createDefaultPage(uid(), "external", idx, ext.sizes[idx]!, sourceKey),
    );
    if (!pages.length) return;
    const index = insertionIndex(this.pages, this.selectedPageIds, placement);
    this.commit((s) => insertPages(s, pages, index));
    this.selectedPageIds = pages.map((p) => p.id);
    this.currentPage = clamp(index + 1, 1, this.pages.length);
    this.updateThumbSelection();
    const pv = this.pageViews.get(pages[0]!.id);
    if (pv) this.scrollToPageElement(pv);
    this.events.onPageChange(this.currentPage);
  }

  private async detectFeatures(): Promise<string[]> {
    if (this.advancedFeatures) return this.advancedFeatures;
    const features: string[] = [];
    if (!this.pdf) return features;
    try {
      const outline = await this.pdf.getOutline();
      if (outline && outline.length) features.push("书签大纲");
    } catch {
      /* ignore */
    }
    try {
      const attachments = await this.pdf.getAttachments();
      if (attachments && Object.keys(attachments).length) features.push("附件");
    } catch {
      /* ignore */
    }
    let hasLinks = false;
    let hasForms = false;
    try {
      const total = this.pdf.numPages as number;
      const check = Math.min(total, 200);
      for (let i = 1; i <= check && !(hasLinks && hasForms); i++) {
        const p = await this.pdf.getPage(i);
        const anns = await p.getAnnotations();
        for (const ann of anns as { subtype?: string }[]) {
          if (ann.subtype === "Link") hasLinks = true;
          if (ann.subtype === "Widget") hasForms = true;
        }
      }
      if (hasLinks) features.push("链接");
      if (hasForms) features.push("表单域");
    } catch {
      /* ignore */
    }
    this.advancedFeatures = features;
    return features;
  }

  async getAdvancedFeatures(): Promise<string[]> {
    return this.detectFeatures();
  }

  // ---------------------------------------------------------------- navigation

  goToPage(n: number): void {
    const page = clamp(Math.round(n), 1, Math.max(1, this.pages.length));
    this.currentPage = page;
    const p = this.pages[page - 1];
    const pv = p ? this.pageViews.get(p.id) : null;
    if (pv) this.scrollToPageElement(pv);
    this.events.onPageChange(page);
    this.updateThumbSelection();
  }

  nextPage(): void {
    this.goToPage(this.currentPage + 1);
  }

  prevPage(): void {
    this.goToPage(this.currentPage - 1);
  }

  private scrollToPageElement(pv: PageView): void {
    const host = this.scroller.getBoundingClientRect();
    const rect = pv.el.getBoundingClientRect();
    this.scroller.scrollTop += rect.top - host.top - 16;
  }

  private onScroll = (): void => {
    if (!this.ready || !this.pages.length) return;
    const host = this.scroller.getBoundingClientRect();
    const probe = host.top + Math.min(host.height * 0.35, 260);
    let bestIndex = 1;
    let bestDist = Infinity;
    this.pages.forEach((p, i) => {
      const pv = this.pageViews.get(p.id);
      if (!pv) return;
      const r = pv.el.getBoundingClientRect();
      if (probe >= r.top && probe <= r.bottom) {
        bestIndex = i + 1;
        bestDist = 0;
      } else if (bestDist !== 0) {
        const dist = Math.min(Math.abs(probe - r.top), Math.abs(probe - r.bottom));
        if (dist < bestDist) {
          bestDist = dist;
          bestIndex = i + 1;
        }
      }
    });
    if (bestIndex !== this.currentPage) {
      this.currentPage = bestIndex;
      this.events.onPageChange(bestIndex);
      this.updateThumbSelection();
    }
  };

  // ---------------------------------------------------------------- original text (MuPDF)

  private ensureSourceWorker(): Worker {
    if (this.sourceWorker) return this.sourceWorker;
    const worker = new Worker(new URL("./sourceText.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<{ type: string; id: number; lines?: RawSourceTextLine[]; message?: string }>) => {
      const msg = event.data;
      const pending = this.sourcePending.get(msg.id);
      if (!pending) return;
      this.sourcePending.delete(msg.id);
      if (msg.type === "result") pending.resolve(msg.lines ?? []);
      else pending.reject(new Error(msg.message || "提取原文字失败"));
    };
    worker.onerror = (event) => {
      for (const pending of this.sourcePending.values()) {
        pending.reject(new Error(event.message || "文字提取模块启动失败"));
      }
      this.sourcePending.clear();
    };
    this.sourceWorker = worker;
    return worker;
  }

  private requestRawLines(url: string, pageIndex: number): Promise<RawSourceTextLine[]> {
    return new Promise((resolve, reject) => {
      const id = ++this.sourceReqId;
      this.sourcePending.set(id, { resolve, reject });
      try {
        this.ensureSourceWorker().postMessage({ type: "extract", id, url, pageIndex });
      } catch (e) {
        this.sourcePending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private async ensureSourceLines(page: EditPage): Promise<SourceTextLine[]> {
    if (page.kind !== "original") return [];
    const cached = this.sourceLines.get(page.sourceIndex);
    if (cached) return cached;
    if (this.sourceLoading.has(page.sourceIndex) || !this.info) return [];
    this.sourceLoading.add(page.sourceIndex);
    try {
      const raw = await this.requestRawLines(this.info.url, page.sourceIndex);
      const lines = normalizeSourceLines(raw, page.baseRotation);
      this.sourceLines.set(page.sourceIndex, lines);
      return lines;
    } catch (e) {
      this.sourceLines.set(page.sourceIndex, []);
      this.events.onToast(
        `提取原文字失败：${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
      return [];
    } finally {
      this.sourceLoading.delete(page.sourceIndex);
      if (this.tool === "source") this.renderSourceOverlaysAll();
    }
  }

  private loadVisibleSourceLines(): void {
    for (const id of this.visible) {
      const pv = this.pageViews.get(id);
      if (pv && pv.page.kind === "original" && !this.sourceLines.has(pv.page.sourceIndex)) {
        void this.ensureSourceLines(pv.page);
      }
    }
  }

  private renderSourceOverlaysAll(): void {
    for (const pv of this.pageViews.values()) this.renderSourceOverlaysForPage(pv);
  }

  private renderSourceOverlaysForPage(pv: PageView): void {
    const layer = pv.sourceLayer;
    layer.innerHTML = "";
    if (this.tool !== "source" || pv.page.kind !== "original") return;
    const lines = this.sourceLines.get(pv.page.sourceIndex);
    if (!lines) {
      if (this.visible.has(pv.page.id)) void this.ensureSourceLines(pv.page);
      return;
    }
    const rot = totalPageRotation(pv.page);
    const size = pageDisplaySize(pv.page);
    const cssW = size.width * this.scale;
    const cssH = size.height * this.scale;
    for (const line of lines) {
      const disp = canonicalRectToDisplay(line.rect, rot);
      const el = document.createElement("div");
      el.className = "edit-source-line";
      el.title = `修改原文字：${line.text}`;
      el.dataset.text = line.text;
      el.style.left = `${disp.x * cssW}px`;
      el.style.top = `${disp.y * cssH}px`;
      el.style.width = `${Math.max(4, disp.w * cssW)}px`;
      el.style.height = `${Math.max(4, disp.h * cssH)}px`;
      el.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this.beginSourceTextEdit(pv, line);
      });
      layer.append(el);
    }
  }

  private beginSourceTextEdit(pv: PageView, line: SourceTextLine): void {
    const page = pv.page;
    const same = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
      Math.abs(a.x - b.x) < 0.004 &&
      Math.abs(a.y - b.y) < 0.004 &&
      Math.abs(a.w - b.w) < 0.004 &&
      Math.abs(a.h - b.h) < 0.004;
    const existing = this.objects.find(
      (o): o is TextObject =>
        o.kind === "text" &&
        o.pageId === page.id &&
        Boolean(o.replaceOriginal) &&
        same(o.replaceOriginal!, line.rect),
    );
    if (existing) {
      this.setTool("select");
      this.selectObject(existing.id);
      this.beginTextEdit(existing.id, true);
      return;
    }
    const w = Math.min(0.98, Math.max(line.rect.w, 12 / Math.max(1, page.baseWidth)));
    const h = Math.min(0.98, Math.max(line.rect.h, 12 / Math.max(1, page.baseHeight)));
    const fontSize = clamp(line.fontSize, 4, 200);
    let y = line.rect.y;
    if (line.baseline && Math.abs(normRot(line.angle)) < 1e-6) {
      // Match the original glyph baseline instead of relying on font ascent.
      y = clamp(
        line.baseline.y - (0.85 * fontSize) / Math.max(1, page.baseHeight),
        0,
        1,
      );
    }
    const base: TextObject = {
      id: uid(),
      pageId: page.id,
      kind: "text",
      x: line.rect.x,
      y,
      w,
      h,
      rotation: line.angle,
      text: line.text,
      fontSize,
      color: line.color || "#111827",
      align: "left",
      lineHeight: 1.2,
      fontFamily: line.fontFamily ?? "noto-sans",
      fontStyle: line.fontStyle ?? "regular",
      replaceOriginal: { ...line.rect },
    };
    const obj = this.syncTextHeight(base, page);
    this.setTool("select");
    this.selectedPageIds = [page.id];
    this.commit((s) => ({ ...s, objects: [...s.objects, obj] }));
    this.selectObject(obj.id);
    this.beginTextEdit(obj.id, true);
  }

  // ---------------------------------------------------------------- thumbnails

  async renderThumbnails(container: HTMLElement): Promise<void> {
    const gen = ++this.thumbGen;
    this.thumbHost = container;
    container.innerHTML = "";
    const wrap = document.createElement("div");
    wrap.className = "thumbs edit-thumbs";
    container.append(wrap);
    const items: { page: EditPage; el: HTMLElement; canvas: HTMLCanvasElement; index: number }[] = [];

    this.pages.forEach((page, index) => {
      const el = document.createElement("div");
      el.className = "thumb edit-thumb";
      el.dataset.pageId = page.id;
      el.draggable = true;
      const canvas = document.createElement("canvas");
      const no = document.createElement("span");
      no.className = "thumb-no";
      no.textContent = String(index + 1);
      const selected = document.createElement("span");
      selected.className = "thumb-selected";
      selected.textContent = "✓";
      el.append(canvas, no, selected);
      wrap.append(el);
      items.push({ page, el, canvas, index });

      el.addEventListener("click", (ev) => {
        this.handleThumbClick(page.id, index, ev);
      });
      el.addEventListener("dblclick", () => this.goToPage(index + 1));
      el.addEventListener("dragstart", (ev) => {
        ev.dataTransfer?.setData("text/plain", page.id);
        if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
        el.classList.add("dragging");
      });
      el.addEventListener("dragend", () => {
        el.classList.remove("dragging");
        wrap.querySelectorAll(".drag-over").forEach((n) => n.classList.remove("drag-over"));
      });
      el.addEventListener("dragover", (ev) => {
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
        el.classList.add("drag-over");
      });
      el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
      el.addEventListener("drop", (ev) => {
        ev.preventDefault();
        el.classList.remove("drag-over");
        const draggedId = ev.dataTransfer?.getData("text/plain") ?? "";
        const from = this.pages.findIndex((p) => p.id === draggedId);
        if (from < 0 || from === index) return;
        this.commit((s) => movePage(s, from, index));
      });
    });
    this.updateThumbSelection();

    // Render thumbnails with a small concurrency pool.
    let next = 0;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const renderOne = async (item: (typeof items)[number]) => {
      if (gen !== this.thumbGen) return;
      const size = pageDisplaySize(item.page);
      const targetW = 132;
      const rot = totalPageRotation(item.page);
      if (item.page.kind === "blank") {
        const w = targetW;
        const h = Math.round((targetW * size.height) / Math.max(1, size.width));
        item.canvas.width = w * dpr;
        item.canvas.height = h * dpr;
        item.canvas.style.width = `${w}px`;
        item.canvas.style.height = `${h}px`;
        const ctx = item.canvas.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, item.canvas.width, item.canvas.height);
        }
        return;
      }
      try {
        const page = await this.getSourcePage(item.page);
        if (gen !== this.thumbGen) return;
        const scale = (targetW / size.width) * dpr;
        const vp = page.getViewport({ scale, rotation: rot });
        item.canvas.width = Math.max(1, Math.floor(vp.width));
        item.canvas.height = Math.max(1, Math.floor(vp.height));
        item.canvas.style.width = `${targetW}px`;
        item.canvas.style.height = "auto";
        const ctx = item.canvas.getContext("2d", { alpha: false });
        if (!ctx) return;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, item.canvas.width, item.canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
      } catch {
        /* ignore thumbnail errors */
      }
    };
    const worker = async () => {
      while (next < items.length) {
        const item = items[next++]!;
        await renderOne(item);
      }
    };
    await Promise.all([worker(), worker()]);
  }

  private handleThumbClick(pageId: string, index: number, ev: MouseEvent): void {
    const result = selectPageIds(this.pages, this.selectedPageIds, pageId, {
      toggle: ev.metaKey || ev.ctrlKey,
      range: ev.shiftKey,
      anchorId: this.anchorPageId,
    });
    this.selectedPageIds = result.selected;
    this.anchorPageId = result.anchor;
    if (!ev.metaKey && !ev.ctrlKey && !ev.shiftKey) this.goToPage(index + 1);
    this.updateThumbSelection();
  }

  private updateThumbSelection(): void {
    if (!this.thumbHost) return;
    const selected = new Set(this.selectedPageIds);
    const currentId = this.pages[this.currentPage - 1]?.id;
    this.thumbHost.querySelectorAll<HTMLElement>(".edit-thumb").forEach((el) => {
      const id = el.dataset.pageId ?? "";
      el.classList.toggle("selected", selected.has(id));
      el.classList.toggle("current", id === currentId);
    });
  }

  private thumbHost: HTMLElement | null = null;

}
