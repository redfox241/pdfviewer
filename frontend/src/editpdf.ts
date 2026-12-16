import fontkit from "@pdf-lib/fontkit";
import {
  PDFDocument,
  StandardFonts,
  concatTransformationMatrix,
  degrees,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from "pdf-lib";
import { bodyText, hexToRgb, type NotePlan, type PdfPageBox } from "./printcore";
import { appendNotes, drawAnnotation } from "./printpdf";
import { isIdentityPageList, objectMatrix, pageDisplaySize, totalPageRotation } from "./editcore";
import { lineOffset, wrapTextWithMeasure } from "./textlayout";
import { effectiveFontFamily, effectiveFontStyle, standardFontKey } from "./textfont";
import type { EditObject, EditPDFHooks, EditPDFJob, EditPage, TextObject } from "./edit-types";
import type { Annotation } from "./model";

function color(hex: string): ReturnType<typeof rgb> {
  const c = hexToRgb(hex);
  return rgb(c.r, c.g, c.b);
}

function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.includes(",") ? base64.slice(base64.indexOf(",") + 1) : base64;
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function friendlyLoadError(e: unknown): Error {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  if (/encrypt|password/i.test(raw)) return new Error("暂不支持加密 PDF 的编辑");
  return new Error(raw || "无法读取 PDF");
}

async function fetchPDFBytes(
  url: string,
  hooks: EditPDFHooks,
  label: string,
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await hooks.fetch(url, { cache: "no-store" });
  } catch (e) {
    throw new Error(`${label}失败：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!response.ok) throw new Error(`读取${label}失败（HTTP ${response.status}）`);
  return new Uint8Array(await response.arrayBuffer());
}

async function loadPDFBytes(bytes: Uint8Array): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    throw friendlyLoadError(e);
  }
}

async function fetchPDF(
  url: string,
  hooks: EditPDFHooks,
  label: string,
): Promise<PDFDocument> {
  return loadPDFBytes(await fetchPDFBytes(url, hooks, label));
}

export function friendlyEditError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  if (/encrypt|password/i.test(raw)) return "暂不支持加密 PDF 的编辑";
  if (/字体/.test(raw)) return raw;
  return raw || "生成编辑副本失败";
}

function copyMetadata(src: PDFDocument, dest: PDFDocument): void {
  try {
    const title = src.getTitle();
    const author = src.getAuthor();
    const subject = src.getSubject();
    const keywords = src.getKeywords();
    const creator = src.getCreator();
    const producer = src.getProducer();
    if (title !== undefined) dest.setTitle(title);
    if (author !== undefined) dest.setAuthor(author);
    if (subject !== undefined) dest.setSubject(subject);
    if (keywords !== undefined) dest.setKeywords([keywords]);
    if (creator !== undefined) dest.setCreator(creator);
    if (producer !== undefined) dest.setProducer(producer);
  } catch {
    // Metadata is best-effort.
  }
}

function pageBox(page: PDFPage, rotation: number): PdfPageBox {
  const crop = page.getCropBox();
  return {
    x: crop.x,
    y: crop.y,
    width: crop.width,
    height: crop.height,
    rotation,
  };
}

interface DrawContext {
  doc: PDFDocument;
  page: PDFPage;
  pageModel: EditPage;
  font: PDFFont | null;
  standardFonts: Map<string, PDFFont>;
  images: Map<string, PDFImage>;
  job: EditPDFJob;
}

async function ensureFont(
  doc: PDFDocument,
  job: EditPDFJob,
  hooks: EditPDFHooks,
  cache: { font: PDFFont | null },
): Promise<PDFFont> {
  if (cache.font) return cache.font;
  let response: Response;
  try {
    response = await hooks.fetch(job.fontUrl, { cache: "force-cache" });
  } catch (e) {
    throw new Error(`读取中文字体失败：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!response.ok) throw new Error(`读取中文字体失败（HTTP ${response.status}）`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  try {
    cache.font = await doc.embedFont(bytes, { subset: true });
  } catch (e) {
    throw new Error(`读取中文字体失败：${e instanceof Error ? e.message : String(e)}`);
  }
  return cache.font;
}

async function textFontFor(ctx: DrawContext, obj: TextObject): Promise<PDFFont> {
  const family = effectiveFontFamily(obj);
  if (family === "noto-sans") {
    if (!ctx.font) throw new Error("缺少中文字体，无法绘制文字");
    return ctx.font;
  }
  const style = effectiveFontStyle(obj);
  const key = standardFontKey(family, style);
  let font = ctx.standardFonts.get(key);
  if (!font) {
    const enumKey = key as keyof typeof StandardFonts;
    font = await ctx.doc.embedFont(StandardFonts[enumKey]);
    ctx.standardFonts.set(key, font);
  }
  return font;
}

async function drawTextObject(ctx: DrawContext, obj: TextObject, box: PdfPageBox): Promise<void> {
  if (!obj.text) return;
  const layout = objectMatrix(obj, box);
  const W = layout.width;
  const H = layout.height;
  if (W <= 0.01 || H <= 0.01) return;
  const font = await textFontFor(ctx, obj);
  const lines = wrapTextWithMeasure(obj.text, {
    fontSize: obj.fontSize,
    lineHeight: obj.lineHeight,
    maxWidth: W,
    measure: (text, size) => font.widthOfTextAtSize(text, size),
  });
  const lineHeight = obj.fontSize * obj.lineHeight;
  ctx.page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(
      layout.matrix[0],
      layout.matrix[1],
      layout.matrix[2],
      layout.matrix[3],
      layout.matrix[4],
      layout.matrix[5],
    ),
  );
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) continue;
    const dx = lineOffset(line, obj.align, W, obj.fontSize, (text, size) =>
      font.widthOfTextAtSize(text, size),
    );
    const baseline = H / 2 - obj.fontSize * 0.85 - i * lineHeight;
    ctx.page.drawText(line, {
      x: -W / 2 + dx,
      y: baseline,
      size: obj.fontSize,
      font,
      color: color(obj.color),
    });
  }
  ctx.page.pushOperators(popGraphicsState());
}

async function drawObject(ctx: DrawContext, obj: EditObject, box: PdfPageBox): Promise<void> {
  const layout = objectMatrix(obj, box);
  const W = layout.width;
  const H = layout.height;
  if (W <= 0.01 || H <= 0.01) return;

  if (obj.kind === "text") {
    await drawTextObject(ctx, obj, box);
    return;
  }

  if (obj.kind === "whiteout") {
    ctx.page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(
        layout.matrix[0],
        layout.matrix[1],
        layout.matrix[2],
        layout.matrix[3],
        layout.matrix[4],
        layout.matrix[5],
      ),
    );
    ctx.page.drawRectangle({
      x: -W / 2,
      y: -H / 2,
      width: W,
      height: H,
      color: color(obj.color),
      borderWidth: 0,
    });
    ctx.page.pushOperators(popGraphicsState());
    return;
  }

  if (obj.kind === "image" || obj.kind === "signature") {
    let image = ctx.images.get(obj.assetId);
    if (!image) {
      const asset = ctx.job.assets[obj.assetId];
      if (!asset) throw new Error("缺少图片资源，无法导出");
      const bytes = base64ToBytes(asset.base64);
      if (/jpe?g/i.test(asset.mime)) image = await ctx.page.doc.embedJpg(bytes);
      else image = await ctx.page.doc.embedPng(bytes);
      ctx.images.set(obj.assetId, image);
    }
    ctx.page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(
        layout.matrix[0],
        layout.matrix[1],
        layout.matrix[2],
        layout.matrix[3],
        layout.matrix[4],
        layout.matrix[5],
      ),
    );
    ctx.page.drawImage(image, {
      x: -W / 2,
      y: -H / 2,
      width: W,
      height: H,
    });
    ctx.page.pushOperators(popGraphicsState());
  }
}

function buildNotePlans(annotations: Annotation[], presentSourcePages: number[]): NotePlan[] {
  const present = new Set(presentSourcePages);
  const noteAnns = annotations
    .filter((a) => a.type === "note" && present.has(a.page))
    .sort((a, b) => {
      if (a.page !== b.page) return a.page - b.page;
      const ay = a.point?.y ?? 0;
      const by = b.point?.y ?? 0;
      if (ay !== by) return ay - by;
      const ax = a.point?.x ?? 0;
      const bx = b.point?.x ?? 0;
      if (ax !== bx) return ax - bx;
      return a.id.localeCompare(b.id);
    });
  const seen = new Set<string>();
  const plans: NotePlan[] = [];
  for (const ann of noteAnns) {
    if (seen.has(ann.id)) continue;
    seen.add(ann.id);
    plans.push({ id: ann.id, page: ann.page, number: plans.length + 1, text: bodyText(ann) });
  }
  return plans;
}

async function drawAnnotationsForPages(
  doc: PDFDocument,
  job: EditPDFJob,
  outputPages: PDFPage[],
  hooks: EditPDFHooks,
  fontCache: { font: PDFFont | null },
): Promise<void> {
  const presentSourcePages: number[] = [];
  const seen = new Set<number>();
  for (const p of job.pages) {
    if (p.kind !== "original") continue;
    const n = p.sourceIndex + 1;
    if (!seen.has(n)) {
      seen.add(n);
      presentSourcePages.push(n);
    }
  }
  if (!job.annotations.length || !presentSourcePages.length) {
    hooks.onProgress(1, 1, "annotations");
    return;
  }
  const notes = buildNotePlans(job.annotations, presentSourcePages);
  const noteNumbers = new Map(notes.map((n) => [n.id, n.number]));
  const hasNotes = job.annotations.some((a) => a.type === "note");
  let latin: PDFFont | null = null;
  if (hasNotes) latin = await doc.embedFont(StandardFonts.HelveticaBold);

  for (let i = 0; i < outputPages.length; i++) {
    const model = job.pages[i]!;
    if (model.kind !== "original") continue;
    const page = outputPages[i]!;
    const list = job.annotations.filter((a) => a.page === model.sourceIndex + 1);
    if (!list.length) continue;
    const box = pageBox(page, model.baseRotation);
    for (const ann of list) {
      drawAnnotation(page, ann, box, noteNumbers.get(ann.id), latin);
    }
  }

  const notesWithText = notes.filter((n) => n.text);
  if (notesWithText.length) {
    const cjk = await ensureFont(doc, job, hooks, fontCache);
    const first = job.pages[0]!;
    const appendixSize = pageDisplaySize(first);
    appendNotes(doc, notesWithText, appendixSize, cjk, () => undefined);
  }
  hooks.onProgress(1, 1, "annotations");
}

function buildRedactionGroups(job: EditPDFJob): {
  pageIndex: number;
  baseRotation: number;
  rects: { x: number; y: number; w: number; h: number }[];
}[] {
  const bySource = new Map<
    number,
    { pageIndex: number; baseRotation: number; rects: { x: number; y: number; w: number; h: number }[] }
  >();
  for (const page of job.pages) {
    if (page.kind !== "original") continue;
    const items = job.objects.filter(
      (o): o is TextObject =>
        o.kind === "text" && o.pageId === page.id && Boolean(o.replaceOriginal),
    );
    if (!items.length) continue;
    const existing = bySource.get(page.sourceIndex);
    const rects = items.map((o) => ({ ...o.replaceOriginal! }));
    if (existing) existing.rects.push(...rects);
    else
      bySource.set(page.sourceIndex, {
        pageIndex: page.sourceIndex,
        baseRotation: page.baseRotation,
        rects,
      });
  }
  return [...bySource.values()];
}

export async function generateEditPDF(job: EditPDFJob, hooks: EditPDFHooks): Promise<Uint8Array> {
  if (!job.pages.length) throw new Error("至少保留一页");
  hooks.onProgress(0, 1, "load");
  const sourceBytes = await fetchPDFBytes(job.originalUrl, hooks, "原 PDF ");
  const redactions = buildRedactionGroups(job);
  let original: PDFDocument;
  if (redactions.length) {
    try {
      const ops = await import("./mupdf-ops");
      const redacted = ops.applyRedactionGroups(sourceBytes, redactions);
      original = await loadPDFBytes(redacted);
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e ?? "");
      if (/encrypt|password/i.test(raw)) throw new Error("暂不支持加密 PDF 的编辑");
      throw new Error(`修改原文字失败：${raw}`);
    }
  } else {
    original = await loadPDFBytes(sourceBytes);
  }

  const total = job.pages.length;
  const identity = job.mode === "save" && isIdentityPageList(job.pages, original.getPageCount());
  const externalDocs = new Map<string, Promise<PDFDocument>>();

  const getExternal = (key: string): Promise<PDFDocument> => {
    let pending = externalDocs.get(key);
    if (!pending) {
      const src = job.externalSources[key];
      if (!src?.url) return Promise.reject(new Error("缺少外部 PDF 来源"));
      pending = fetchPDF(src.url, hooks, "外部 PDF ");
      externalDocs.set(key, pending);
    }
    return pending;
  };

  let doc: PDFDocument;
  const outputPages: PDFPage[] = [];

  if (identity) {
    doc = original;
    for (let i = 0; i < job.pages.length; i++) {
      const model = job.pages[i]!;
      const page = doc.getPage(model.sourceIndex);
      const rot = totalPageRotation(model);
      if (rot !== model.baseRotation) page.setRotation(degrees(rot));
      outputPages.push(page);
    }
  } else {
    doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    copyMetadata(original, doc);
    for (let i = 0; i < job.pages.length; i++) {
      const model = job.pages[i]!;
      let page: PDFPage;
      if (model.kind === "blank") {
        page = doc.addPage([model.blankWidth ?? model.baseWidth, model.blankHeight ?? model.baseHeight]);
      } else if (model.kind === "original") {
        const [copied] = await doc.copyPages(original, [model.sourceIndex]);
        if (!copied) throw new Error("复制原页面失败");
        page = doc.addPage(copied);
      } else {
        const key = model.sourceKey ?? "";
        const ext = await getExternal(key);
        const [copied] = await doc.copyPages(ext, [model.sourceIndex]);
        if (!copied) throw new Error("复制外部页面失败");
        page = doc.addPage(copied);
      }
      page.setRotation(degrees(totalPageRotation(model)));
      outputPages.push(page);
      hooks.onProgress(i + 1, total, "copy");
    }
  }
  if (identity) doc.registerFontkit(fontkit);

  const fontCache: { font: PDFFont | null } = { font: null };
  const standardFonts = new Map<string, PDFFont>();
  const images = new Map<string, PDFImage>();

  // Pre-embed the CJK font only when at least one text object resolves to it
  // (Chinese/non-WinAnsi text or explicitly chosen Noto Sans).
  const needsCjkFont = job.objects.some(
    (o) => o.kind === "text" && o.text.length > 0 && effectiveFontFamily(o) === "noto-sans",
  );
  if (needsCjkFont) await ensureFont(doc, job, hooks, fontCache);

  for (let i = 0; i < job.pages.length; i++) {
    const model = job.pages[i]!;
    const page = outputPages[i]!;
    const box = pageBox(page, totalPageRotation(model));
    const list = job.objects.filter((o) => o.pageId === model.id);
    for (const obj of list) {
      await drawObject(
        { doc, page, pageModel: model, font: fontCache.font, standardFonts, images, job },
        obj,
        box,
      );
    }
    hooks.onProgress(i + 1, total, "draw");
  }

  if (job.includeAnnotations) {
    await drawAnnotationsForPages(doc, { ...job, annotations: job.annotations }, outputPages, hooks, fontCache);
  } else {
    hooks.onProgress(1, 1, "annotations");
  }

  hooks.onProgress(1, 1, "save");
  return doc.save();
}
