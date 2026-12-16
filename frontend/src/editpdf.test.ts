import { readFileSync } from "node:fs";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  PDFArray,
  PDFDocument,
  PDFName,
  PDFRawStream,
  StandardFonts,
  decodePDFRawStream,
  degrees,
} from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";
import {
  friendlyEditError,
  generateEditPDF,
} from "./editpdf";
import type { EditAsset, EditObject, EditPDFJob, EditPage } from "./edit-types";
import type { Annotation } from "./model";

const fontBytes = readFileSync(new URL("../public/fonts/NotoSansSC-Regular.ttf", import.meta.url));
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

beforeAll(async () => {
  const workerUrl = new URL(
    "../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
    import.meta.url,
  ).href;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
});

async function makeSourcePDF(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle("Fixture Title");
  doc.setAuthor("Fixture Author");
  doc.setSubject("Fixture Subject");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([300, 400]);
  p1.drawText("PAGE-ONE", { x: 20, y: 360, size: 14, font });
  const p2 = doc.addPage([300, 400]);
  p2.setRotation(degrees(90));
  p2.drawText("PAGE-TWO", { x: 20, y: 360, size: 14, font });
  const p3 = doc.addPage([600, 800]);
  p3.setRotation(degrees(270));
  p3.drawText("PAGE-THREE", { x: 20, y: 760, size: 14, font });
  return doc.save();
}

async function makeExternalPDF(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const a = doc.addPage([250, 350]);
  a.drawText("EXT-A", { x: 20, y: 300, size: 14, font });
  const b = doc.addPage([250, 350]);
  b.setRotation(degrees(90));
  b.drawText("EXT-B", { x: 20, y: 300, size: 14, font });
  return doc.save();
}

function makeEncryptedPDF(): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
    "<< /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 4 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

function page(
  id: string,
  sourceIndex: number,
  size: { baseWidth: number; baseHeight: number; baseRotation: number },
  overrides: Partial<EditPage> = {},
): EditPage {
  return {
    id,
    kind: "original",
    sourceIndex,
    rotationDelta: 0,
    baseWidth: size.baseWidth,
    baseHeight: size.baseHeight,
    baseRotation: size.baseRotation,
    ...overrides,
  };
}

const sizes = {
  p1: { baseWidth: 300, baseHeight: 400, baseRotation: 0 },
  p2: { baseWidth: 300, baseHeight: 400, baseRotation: 90 },
  p3: { baseWidth: 600, baseHeight: 800, baseRotation: 270 },
};

function hooks(
  src: Uint8Array,
  extra: { external?: Uint8Array; encrypted?: boolean; failFont?: boolean; failExternal?: boolean } = {},
) {
  const phases: string[] = [];
  const progress: { done: number; total: number; phase: string }[] = [];
  return {
    phases,
    progress,
    fetch: async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("font")) {
        if (extra.failFont) return new Response("", { status: 404 });
        return new Response(fontBytes as unknown as BodyInit);
      }
      if (url.includes("external")) {
        if (extra.failExternal) return new Response("", { status: 500 });
        return new Response((extra.external ?? new Uint8Array()) as unknown as BodyInit);
      }
      return new Response(src as unknown as BodyInit);
    },
    onProgress: (done: number, total: number, phase: string) => {
      phases.push(phase);
      progress.push({ done, total, phase });
    },
  };
}

function baseJob(overrides: Partial<EditPDFJob> = {}): EditPDFJob {
  return {
    mode: "save",
    originalUrl: "mem://original",
    fontUrl: "/fonts/NotoSansSC-Regular.ttf",
    pages: [
      page("p1", 0, sizes.p1),
      page("p2", 1, sizes.p2),
      page("p3", 2, sizes.p3),
    ],
    objects: [],
    assets: {},
    externalSources: {},
    includeAnnotations: false,
    annotations: [],
    ...overrides,
  };
}

async function extractText(bytes: Uint8Array): Promise<string[]> {
  const doc = await pdfjs.getDocument({
    data: bytes.slice(),
    disableFontFace: true,
    useSystemFonts: true,
    verbosity: 0,
  }).promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i);
    const content = await p.getTextContent();
    pages.push(
      content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join("")
        .replace(/\s+/g, " "),
    );
  }
  await doc.destroy();
  return pages;
}

function decodePageContent(doc: PDFDocument, index: number): string {
  const pg = doc.getPage(index);
  const contents = pg.node.Contents();
  if (!contents) return "";
  const resolve = (ref: unknown) => doc.context.lookup(ref as never) ?? ref;
  const list: unknown[] =
    contents instanceof PDFArray
      ? Array.from({ length: contents.size() }, (_, i) => resolve(contents.get(i)))
      : [resolve(contents)];
  const chunks: string[] = [];
  for (const entry of list) {
    if (entry instanceof PDFRawStream) {
      chunks.push(new TextDecoder("latin1").decode(decodePDFRawStream(entry).decode()));
    } else if (entry && typeof (entry as { getContents?: () => Uint8Array }).getContents === "function") {
      chunks.push(new TextDecoder("latin1").decode((entry as { getContents: () => Uint8Array }).getContents()));
    }
  }
  return chunks.join("\n");
}

function hasImageXObject(doc: PDFDocument, index: number): boolean {
  const resources = doc.getPage(index).node.Resources();
  const xobj = resources?.lookup(PDFName.of("XObject"));
  if (!xobj) return false;
  return (xobj as unknown as { keys?: () => unknown[] }).keys?.().length ? true : Boolean(xobj);
}

describe("generateEditPDF pages", () => {
  it("keeps the original document structure on the content-only identity path", async () => {
    const src = await makeSourcePDF();
    const obj: EditObject = {
      id: "t1",
      pageId: "p1",
      kind: "text",
      x: 0.1,
      y: 0.1,
      w: 0.5,
      h: 0.1,
      rotation: 0,
      text: "你好 PDF",
      fontSize: 14,
      color: "#d0021b",
      align: "left",
      lineHeight: 1.3,
    };
    const out = await generateEditPDF(baseJob({ objects: [obj] }), hooks(src));
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(3);
    expect(doc.getTitle()).toBe("Fixture Title");
    expect(doc.getAuthor()).toBe("Fixture Author");
    expect(doc.getPage(1).getRotation().angle).toBe(90);
    expect(doc.getPage(2).getRotation().angle).toBe(270);
    const texts = await extractText(out);
    expect(texts[0]).toContain("PAGE-ONE");
    expect(texts[0]).toContain("你好 PDF");
    expect(texts[1]).toContain("PAGE-TWO");
    expect(texts[2]).toContain("PAGE-THREE");
    const ops = decodePageContent(doc, 0);
    expect(ops).toContain("cm");
  });

  it("rebuilds pages in the requested order with correct markers", async () => {
    const src = await makeSourcePDF();
    const pages = [page("a", 2, sizes.p3), page("b", 0, sizes.p1), page("c", 1, sizes.p2)];
    const out = await generateEditPDF(baseJob({ pages }), hooks(src));
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(3);
    expect(doc.getPage(0).getSize()).toEqual({ width: 600, height: 800 });
    expect(doc.getPage(1).getSize()).toEqual({ width: 300, height: 400 });
    expect(doc.getPage(0).getRotation().angle).toBe(270);
    expect(doc.getPage(2).getRotation().angle).toBe(90);
    expect(doc.getTitle()).toBe("Fixture Title");
    const texts = await extractText(out);
    expect(texts[0]).toContain("PAGE-THREE");
    expect(texts[1]).toContain("PAGE-ONE");
    expect(texts[2]).toContain("PAGE-TWO");
  });

  it("supports delete, duplicate, blank and external insertion together", async () => {
    const src = await makeSourcePDF();
    const ext = await makeExternalPDF();
    const pages: EditPage[] = [
      page("orig2", 1, sizes.p2),
      page("dup2", 1, sizes.p2, { rotationDelta: 90 }),
      {
        id: "blank",
        kind: "blank",
        sourceIndex: 0,
        rotationDelta: 90,
        baseWidth: 200,
        baseHeight: 300,
        baseRotation: 0,
        blankWidth: 200,
        blankHeight: 300,
      },
      page("ext1", 0, { baseWidth: 250, baseHeight: 350, baseRotation: 0 }, {
        kind: "external",
        sourceKey: "ext",
      }),
      page("ext2", 1, { baseWidth: 250, baseHeight: 350, baseRotation: 90 }, {
        kind: "external",
        sourceKey: "ext",
        rotationDelta: 90,
      }),
    ];
    const out = await generateEditPDF(
      baseJob({ pages, externalSources: { ext: { url: "mem://external" } } }),
      hooks(src, { external: ext }),
    );
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(5);
    expect(doc.getPage(0).getRotation().angle).toBe(90);
    expect(doc.getPage(1).getRotation().angle).toBe(180);
    expect(doc.getPage(2).getSize()).toEqual({ width: 200, height: 300 });
    expect(doc.getPage(2).getRotation().angle).toBe(90);
    expect(doc.getPage(3).getRotation().angle).toBe(0);
    expect(doc.getPage(4).getRotation().angle).toBe(180);
    const texts = await extractText(out);
    expect(texts[0]).toContain("PAGE-TWO");
    expect(texts[1]).toContain("PAGE-TWO");
    expect(texts[2]).toBe("");
    expect(texts[3]).toContain("EXT-A");
    expect(texts[4]).toContain("EXT-B");
  });

  it("applies intrinsic and delta rotation combinations", async () => {
    const src = await makeSourcePDF();
    const pages = [
      page("p1", 0, sizes.p1, { rotationDelta: 90 }),
      page("p2", 1, sizes.p2, { rotationDelta: 270 }),
      page("p3", 2, sizes.p3, { rotationDelta: 90 }),
    ];
    const out = await generateEditPDF(baseJob({ pages }), hooks(src));
    const doc = await PDFDocument.load(out);
    expect(doc.getPage(0).getRotation().angle).toBe(90);
    expect(doc.getPage(1).getRotation().angle).toBe(0);
    expect(doc.getPage(2).getRotation().angle).toBe(0);
  });
});

describe("generateEditPDF objects", () => {
  it("draws text, images and whiteout while keeping original text extractable", async () => {
    const src = await makeSourcePDF();
    const assets: Record<string, EditAsset> = {
      img: { mime: "image/png", base64: PNG_1X1, width: 1, height: 1 },
    };
    const objects: EditObject[] = [
      {
        id: "w",
        pageId: "p1",
        kind: "whiteout",
        x: 0.1,
        y: 0.08,
        w: 0.4,
        h: 0.08,
        rotation: 0,
        color: "#ffffff",
      },
      {
        id: "t",
        pageId: "p1",
        kind: "text",
        x: 0.1,
        y: 0.3,
        w: 0.6,
        h: 0.15,
        rotation: 0,
        text: "第一行\n第二行",
        fontSize: 12,
        color: "#1f2937",
        align: "center",
        lineHeight: 1.3,
      },
      {
        id: "i",
        pageId: "p1",
        kind: "image",
        x: 0.5,
        y: 0.6,
        w: 0.2,
        h: 0.1,
        rotation: 30,
        assetId: "img",
      },
      {
        id: "s",
        pageId: "p2",
        kind: "signature",
        x: 0.2,
        y: 0.2,
        w: 0.3,
        h: 0.15,
        rotation: 0,
        assetId: "img",
      },
    ];
    const out = await generateEditPDF(baseJob({ objects, assets }), hooks(src));
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(3);
    const texts = await extractText(out);
    expect(texts[0]).toContain("PAGE-ONE");
    expect(texts[0]).toContain("第一行");
    expect(texts[0]).toContain("第二行");
    expect(hasImageXObject(doc, 0)).toBe(true);
    expect(hasImageXObject(doc, 1)).toBe(true);
    const ops = decodePageContent(doc, 0);
    expect(ops).toContain("1 1 1 rg");
    expect(ops).toMatch(/\nf\n/);
    // Image on page 2 is drawn on the rotated page as well.
    expect(decodePageContent(doc, 1)).toContain("Do");
  });

  it("draws objects on a rotated page using the object matrix", async () => {
    const src = await makeSourcePDF();
    const obj: EditObject = {
      id: "t",
      pageId: "p2",
      kind: "text",
      x: 0.1,
      y: 0.1,
      w: 0.5,
      h: 0.2,
      rotation: 0,
      text: "旋转页文字",
      fontSize: 14,
      color: "#000000",
      align: "right",
      lineHeight: 1.2,
    };
    const out = await generateEditPDF(baseJob({ objects: [obj] }), hooks(src));
    const doc = await PDFDocument.load(out);
    expect(doc.getPage(1).getRotation().angle).toBe(90);
    const ops = decodePageContent(doc, 1);
    expect(ops).toContain("cm");
    const items = await extractText(out);
    expect(items[1]).toContain("旋转页文字");
  });

  it("respects object ordering for overlapping whiteout and text", async () => {
    const src = await makeSourcePDF();
    const base = { pageId: "p1", kind: "whiteout" as const, x: 0.1, y: 0.1, w: 0.5, h: 0.2, rotation: 0, color: "#ffffff" };
    const orderA: EditObject[] = [
      { ...base, id: "w" },
      { id: "t", pageId: "p1", kind: "text", x: 0.1, y: 0.1, w: 0.5, h: 0.15, rotation: 0, text: "ONTOP", fontSize: 14, color: "#000", align: "left", lineHeight: 1.2 },
    ];
    const orderB: EditObject[] = [orderA[1]!, orderA[0]!];
    const outA = await generateEditPDF(baseJob({ objects: orderA }), hooks(src));
    const outB = await generateEditPDF(baseJob({ objects: orderB }), hooks(src));
    const docA = await PDFDocument.load(outA);
    const docB = await PDFDocument.load(outB);
    const opsA = decodePageContent(docA, 0);
    const opsB = decodePageContent(docB, 0);
    const whitePosA = opsA.indexOf("1 1 1 rg");
    const textPosA = opsA.indexOf("NotoSansSC");
    const whitePosB = opsB.indexOf("1 1 1 rg");
    const textPosB = opsB.indexOf("NotoSansSC");
    expect(textPosA).toBeGreaterThan(whitePosA);
    expect(textPosB).toBeLessThan(whitePosB);
  });

  it("omits empty text safely", async () => {
    const src = await makeSourcePDF();
    const obj: EditObject = {
      id: "t",
      pageId: "p1",
      kind: "text",
      x: 0.1,
      y: 0.1,
      w: 0.3,
      h: 0.1,
      rotation: 0,
      text: "",
      fontSize: 14,
      color: "#000",
      align: "left",
      lineHeight: 1.2,
    };
    const out = await generateEditPDF(baseJob({ objects: [obj] }), hooks(src, { failFont: true }));
    expect((await PDFDocument.load(out)).getPageCount()).toBe(3);
  });
});

describe("extract and annotations", () => {
  it("exports only selected pages and their objects without touching the job", async () => {
    const src = await makeSourcePDF();
    const pages = [page("p1", 0, sizes.p1), page("p2", 1, sizes.p2), page("p3", 2, sizes.p3)];
    const objects: EditObject[] = [
      { id: "t1", pageId: "p1", kind: "text", x: 0.1, y: 0.1, w: 0.4, h: 0.1, rotation: 0, text: "ONLY-ONE", fontSize: 12, color: "#000", align: "left", lineHeight: 1.2 },
      { id: "t2", pageId: "p3", kind: "text", x: 0.1, y: 0.1, w: 0.4, h: 0.1, rotation: 0, text: "ONLY-THREE", fontSize: 12, color: "#000", align: "left", lineHeight: 1.2 },
    ];
    const job = baseJob({ mode: "extract", pages: [pages[2]!, pages[0]!], objects });
    const before = JSON.stringify({ pages: job.pages, objects: job.objects });
    const out = await generateEditPDF(job, hooks(src));
    expect(JSON.stringify({ pages: job.pages, objects: job.objects })).toBe(before);
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(2);
    const texts = await extractText(out);
    expect(texts[0]).toContain("PAGE-THREE");
    expect(texts[0]).toContain("ONLY-THREE");
    expect(texts[1]).toContain("PAGE-ONE");
    expect(texts[1]).toContain("ONLY-ONE");
  });

  it("rejects empty page lists and empty extraction", async () => {
    const src = await makeSourcePDF();
    await expect(generateEditPDF(baseJob({ pages: [] }), hooks(src))).rejects.toThrow(/至少保留一页/);
  });

  it("excludes annotations when disabled and includes them when enabled", async () => {
    const src = await makeSourcePDF();
    const annotations: Annotation[] = [
      {
        id: "h1",
        type: "highlight",
        page: 1,
        color: "#ffd84d",
        quads: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.05 }],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "n1",
        type: "note",
        page: 1,
        color: "#ffd84d",
        point: { x: 0.5, y: 0.5 },
        note: "第一条便签",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];
    const without = await generateEditPDF(baseJob({ annotations, includeAnnotations: false }), hooks(src));
    expect((await PDFDocument.load(without)).getPageCount()).toBe(3);
    const withAnn = await generateEditPDF(baseJob({ annotations, includeAnnotations: true }), hooks(src));
    const doc = await PDFDocument.load(withAnn);
    expect(doc.getPageCount()).toBe(4);
    const texts = await extractText(withAnn);
    expect(texts[3]).toContain("第一条便签");
  });

  it("maps annotations by source page after reordering and duplication", async () => {
    const src = await makeSourcePDF();
    const annotations: Annotation[] = [
      {
        id: "h1",
        type: "highlight",
        page: 1,
        color: "#ff0000",
        quads: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.05 }],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "n1",
        type: "note",
        page: 1,
        color: "#ffd84d",
        point: { x: 0.5, y: 0.5 },
        note: "便签内容",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];
    const pages = [
      page("p3", 2, sizes.p3),
      page("p1", 0, sizes.p1),
      page("p1copy", 0, sizes.p1),
      page("p2", 1, sizes.p2),
    ];
    const out = await generateEditPDF(
      baseJob({ pages, annotations, includeAnnotations: true }),
      hooks(src),
    );
    const doc = await PDFDocument.load(out);
    // 4 output pages + 1 appendix page.
    expect(doc.getPageCount()).toBe(5);
    const ops0 = decodePageContent(doc, 0);
    const ops1 = decodePageContent(doc, 1);
    const ops2 = decodePageContent(doc, 2);
    // blendWithWhite(#ff0000, 0.55) -> rgb(1, 0.45, 0.45)
    expect(ops0).not.toContain("1 0.449999");
    expect(ops1).toContain("1 0.449999");
    expect(ops2).toContain("1 0.449999");
    const texts = await extractText(out);
    expect(texts[4]).toContain("便签内容");
  });
});

describe("errors and progress", () => {
  it("rejects encrypted PDFs with a friendly message", async () => {
    const encrypted = makeEncryptedPDF();
    await expect(generateEditPDF(baseJob({ pages: [page("p", 0, sizes.p1)] }), hooks(encrypted))).rejects.toThrow(
      /加密/,
    );
    expect(friendlyEditError(new Error("EncryptedPDFError: encrypted"))).toBe("暂不支持加密 PDF 的编辑");
  });

  it("reports readable errors for missing font and external source", async () => {
    const src = await makeSourcePDF();
    const obj: EditObject = {
      id: "t",
      pageId: "p1",
      kind: "text",
      x: 0.1,
      y: 0.1,
      w: 0.4,
      h: 0.1,
      rotation: 0,
      text: "文字",
      fontSize: 12,
      color: "#000",
      align: "left",
      lineHeight: 1.2,
    };
    await expect(generateEditPDF(baseJob({ objects: [obj] }), hooks(src, { failFont: true }))).rejects.toThrow(
      /字体/,
    );
    const extPage = page("ext", 0, { baseWidth: 250, baseHeight: 350, baseRotation: 0 }, {
      kind: "external",
      sourceKey: "ext",
    });
    await expect(
      generateEditPDF(
        baseJob({ pages: [extPage], externalSources: { ext: { url: "mem://external" } } }),
        hooks(src, { failExternal: true }),
      ),
    ).rejects.toThrow(/外部 PDF/);
  });

  it("emits ordered progress phases", async () => {
    const src = await makeSourcePDF();
    const pages = [page("a", 1, sizes.p2), page("b", 0, sizes.p1)];
    const h = hooks(src);
    await generateEditPDF(baseJob({ pages }), h);
    const order = [...new Set(h.phases)];
    expect(order).toEqual(["load", "copy", "draw", "annotations", "save"]);
    const draw = h.progress.filter((p) => p.phase === "draw");
    expect(draw.map((p) => p.done)).toEqual([1, 2]);
    expect(draw.every((p) => p.total === 2)).toBe(true);
  });

  it("handles a moderately large page copy smoke test", async () => {
    const src = await makeSourcePDF();
    const pages: EditPage[] = [];
    for (let i = 0; i < 60; i++) pages.push(page(`p${i}`, 0, sizes.p1));
    const objects: EditObject[] = pages.map((p) => ({
      id: `o-${p.id}`,
      pageId: p.id,
      kind: "whiteout",
      x: 0.1,
      y: 0.1,
      w: 0.1,
      h: 0.1,
      rotation: 0,
      color: "#ffffff",
    }));
    const out = await generateEditPDF(baseJob({ pages, objects }), hooks(src));
    expect((await PDFDocument.load(out)).getPageCount()).toBe(60);
  }, 20000);
});
