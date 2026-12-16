import { readFileSync } from "node:fs";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { PDFArray, PDFDocument, PDFName, PDFRawStream, StandardFonts, decodePDFRawStream, degrees, rgb } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";
import {
  applyRedactionGroups,
  colorToHex,
  extractSourceLinesFromBytes,
} from "./mupdf-ops";
import { generateEditPDF } from "./editpdf";
import { rotateQuad } from "./model";
import type { EditObject, EditPDFJob, EditPage } from "./edit-types";
import type { RawSourceTextLine } from "./edit-types";

const fontBytes = readFileSync(new URL("../public/fonts/NotoSansSC-Regular.ttf", import.meta.url));
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

beforeAll(() => {
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    "../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
    import.meta.url,
  ).href;
});

async function makeSource(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle("MuPDF Fixture");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 400]);
  page.drawText("KEEP LINE", { x: 20, y: 360, size: 14, font });
  page.drawText("OLD LINE", { x: 20, y: 320, size: 14, font });
  page.drawText("RED LINE", { x: 20, y: 280, size: 14, font, color: rgb(1, 0, 0) });
  return doc.save();
}

async function makeRotatedSource(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 400]);
  page.drawText("ROTATED-OLD", { x: 20, y: 360, size: 14, font });
  page.setRotation(degrees(90));
  return doc.save();
}

function findLine(lines: RawSourceTextLine[], needle: string): RawSourceTextLine {
  const found = lines.find((l) => l.text.includes(needle));
  if (!found) throw new Error(`line not found: ${needle} in ${JSON.stringify(lines)}`);
  return found;
}

async function extractText(bytes: Uint8Array): Promise<string[]> {
  const doc = await pdfjs.getDocument({
    data: bytes.slice(),
    disableFontFace: true,
    useSystemFonts: true,
    verbosity: 0,
  }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    out.push(
      content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join("")
        .replace(/\s+/g, " "),
    );
  }
  await doc.destroy();
  return out;
}

function pdfHooks(src: Uint8Array, external?: Uint8Array, fontStatus = 200) {
  return {
    fetch: async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("font")) {
        return fontStatus === 200
          ? new Response(fontBytes as unknown as BodyInit)
          : new Response("", { status: fontStatus });
      }
      if (url.includes("external")) return new Response((external ?? src) as unknown as BodyInit);
      return new Response(src as unknown as BodyInit);
    },
    onProgress: () => undefined,
  };
}

function pageModel(overrides: Partial<EditPage> = {}): EditPage {
  return {
    id: "p1",
    kind: "original",
    sourceIndex: 0,
    rotationDelta: 0,
    baseWidth: 300,
    baseHeight: 400,
    baseRotation: 0,
    ...overrides,
  };
}

function job(overrides: Partial<EditPDFJob> = {}): EditPDFJob {
  return {
    mode: "save",
    originalUrl: "mem://original",
    fontUrl: "/fonts/NotoSansSC-Regular.ttf",
    pages: [pageModel()],
    objects: [],
    assets: {},
    externalSources: {},
    includeAnnotations: false,
    annotations: [],
    ...overrides,
  };
}

describe("MuPDF source extraction", () => {
  it("extracts line text, font size, color and normalized bbox", async () => {
    const src = await makeSource();
    const lines = extractSourceLinesFromBytes(src, 0);
    const old = findLine(lines, "OLD LINE");
    expect(old.text).toBe("OLD LINE");
    expect(old.fontSize).toBeCloseTo(14, 1);
    expect(old.color).toBe("#000000");
    expect(old.rect.x).toBeGreaterThan(0);
    expect(old.rect.x).toBeLessThan(1);
    expect(old.rect.w).toBeGreaterThan(0);
    expect(old.rect.h).toBeGreaterThan(0);
    expect(old.rect.y + old.rect.h).toBeLessThanOrEqual(1.01);
    const red = findLine(lines, "RED LINE");
    expect(red.color).toBe("#ff0000");
    const keep = findLine(lines, "KEEP LINE");
    expect(keep.rect.y).toBeLessThan(old.rect.y);
  });

  it("detects font family/style traits and baseline origin", async () => {
    const doc = await PDFDocument.create();
    const times = await doc.embedFont(StandardFonts.TimesRomanBoldItalic);
    const courier = await doc.embedFont(StandardFonts.Courier);
    const page = doc.addPage([300, 400]);
    page.drawText("SERIF TITLE", { x: 20, y: 360, size: 14, font: times });
    page.drawText("mono code", { x: 20, y: 320, size: 12, font: courier });
    const bytes = await doc.save();
    const lines = extractSourceLinesFromBytes(bytes, 0);
    const serif = findLine(lines, "SERIF TITLE");
    expect(serif.fontFamily).toBe("times");
    expect(serif.fontStyle).toBe("bold-italic");
    expect(serif.baseline).toBeDefined();
    expect(serif.baseline!.y).toBeGreaterThan(0);
    const mono = findLine(lines, "mono code");
    expect(mono.fontFamily).toBe("courier");
    expect(mono.fontStyle).toBe("regular");
    const helvetica = findLine(extractSourceLinesFromBytes(await makeSource(), 0), "KEEP LINE");
    expect(helvetica.fontFamily).toBe("helvetica");
  });

  it("handles rotated pages and reports display-space geometry", async () => {
    const src = await makeRotatedSource();
    const lines = extractSourceLinesFromBytes(src, 0);
    const line = findLine(lines, "ROTATED-OLD");
    // Rotated 90: the displayed line is vertical and tall.
    expect(line.rect.h).toBeGreaterThan(line.rect.w);
    expect(Math.abs(line.angle)).toBeGreaterThan(45);
  });
});

describe("MuPDF true text redaction", () => {
  it("removes only the targeted original text and keeps other text/metadata", async () => {
    const src = await makeSource();
    const lines = extractSourceLinesFromBytes(src, 0);
    const old = findLine(lines, "OLD LINE");
    const redacted = applyRedactionGroups(src, [
      { pageIndex: 0, baseRotation: 0, rects: [old.rect] },
    ]);
    const after = extractSourceLinesFromBytes(redacted, 0);
    const texts = after.map((l) => l.text);
    expect(texts).toContain("KEEP LINE");
    expect(texts).toContain("RED LINE");
    expect(texts).not.toContain("OLD LINE");
    const doc = await PDFDocument.load(redacted);
    expect(doc.getTitle()).toBe("MuPDF Fixture");
    expect(doc.getPageCount()).toBe(1);
  });

  it("removes original text on a page with intrinsic rotation", async () => {
    const src = await makeRotatedSource();
    const lines = extractSourceLinesFromBytes(src, 0);
    const line = findLine(lines, "ROTATED-OLD");
    const canonical = rotateQuad(line.rect, 270);
    const redacted = applyRedactionGroups(src, [
      { pageIndex: 0, baseRotation: 90, rects: [canonical] },
    ]);
    expect(extractSourceLinesFromBytes(redacted, 0).map((l) => l.text)).not.toContain(
      "ROTATED-OLD",
    );
    const doc = await PDFDocument.load(redacted);
    expect(doc.getPage(0).getRotation().angle).toBe(90);
  });
});

describe("generateEditPDF with original text replacement", () => {
  it("truly deletes the old text and draws the replacement text", async () => {
    const src = await makeSource();
    const lines = extractSourceLinesFromBytes(src, 0);
    const old = findLine(lines, "OLD LINE");
    const obj: EditObject = {
      id: "rep",
      pageId: "p1",
      kind: "text",
      x: old.rect.x,
      y: old.rect.y,
      w: old.rect.w,
      h: old.rect.h,
      rotation: 0,
      text: "新文字替换",
      fontSize: 14,
      color: "#111827",
      align: "left",
      lineHeight: 1.2,
      replaceOriginal: old.rect,
    };
    const out = await generateEditPDF(job({ objects: [obj] }), pdfHooks(src));
    const texts = await extractText(out);
    expect(texts[0]).toContain("KEEP LINE");
    expect(texts[0]).toContain("新文字替换");
    expect(texts[0]).not.toContain("OLD LINE");
    // True removal: MuPDF structured extraction (not just pdf.js text layer) agrees.
    const remaining = extractSourceLinesFromBytes(out, 0).map((l) => l.text);
    expect(remaining.join(" ")).not.toContain("OLD LINE");
  });

  it("uses built-in Times fonts for Latin replacements without loading NotoSansSC", async () => {
    const src = await makeSource();
    const old = findLine(extractSourceLinesFromBytes(src, 0), "OLD LINE");
    const obj: EditObject = {
      id: "serif",
      pageId: "p1",
      kind: "text",
      x: old.rect.x,
      y: old.rect.y,
      w: old.rect.w,
      h: old.rect.h,
      rotation: 0,
      text: "SERIF NEW TITLE",
      fontSize: 14,
      color: "#111827",
      align: "left",
      lineHeight: 1.2,
      fontFamily: "times",
      fontStyle: "bold",
      replaceOriginal: old.rect,
    };
    const out = await generateEditPDF(job({ objects: [obj] }), pdfHooks(src, undefined, 404));
    const muJoined = extractSourceLinesFromBytes(out, 0)
      .map((l) => l.text)
      .join("")
      .replace(/\s+/g, "");
    expect(muJoined).toContain("SERIFNEWTITLE");
    expect(muJoined).not.toContain("OLDLINE");
    const doc = await PDFDocument.load(out);
    expect(decodePageContent(doc, 0)).toContain("Times-Bold");
  });

  it("falls back to NotoSansSC when standard-family text contains Chinese", async () => {
    const src = await makeSource();
    const old = findLine(extractSourceLinesFromBytes(src, 0), "OLD LINE");
    const obj: EditObject = {
      id: "mixed",
      pageId: "p1",
      kind: "text",
      x: old.rect.x,
      y: old.rect.y,
      w: old.rect.w,
      h: old.rect.h,
      rotation: 0,
      text: "Times 回退中文",
      fontSize: 14,
      color: "#111827",
      align: "left",
      lineHeight: 1.2,
      fontFamily: "times",
      fontStyle: "bold",
      replaceOriginal: old.rect,
    };
    await expect(generateEditPDF(job({ objects: [obj] }), pdfHooks(src, undefined, 404))).rejects.toThrow(
      /字体/,
    );
    const out = await generateEditPDF(job({ objects: [obj] }), pdfHooks(src));
    const texts = await extractText(out);
    expect(texts[0]).toContain("Times 回退中文");
    expect(texts[0]).not.toContain("OLD LINE");
  });

  it("supports deleting original text by leaving replacement text empty", async () => {
    const src = await makeSource();
    const old = findLine(extractSourceLinesFromBytes(src, 0), "OLD LINE");
    const obj: EditObject = {
      id: "del",
      pageId: "p1",
      kind: "text",
      x: old.rect.x,
      y: old.rect.y,
      w: old.rect.w,
      h: old.rect.h,
      rotation: 0,
      text: "",
      fontSize: 14,
      color: "#111827",
      align: "left",
      lineHeight: 1.2,
      replaceOriginal: old.rect,
    };
    const out = await generateEditPDF(job({ objects: [obj] }), pdfHooks(src));
    const texts = await extractText(out);
    expect(texts[0]).toContain("KEEP LINE");
    expect(texts[0]).not.toContain("OLD LINE");
  });

  it("replaces text on a rotated page", async () => {
    const src = await makeRotatedSource();
    const line = findLine(extractSourceLinesFromBytes(src, 0), "ROTATED-OLD");
    const canonical = rotateQuad(line.rect, 270);
    const obj: EditObject = {
      id: "rot",
      pageId: "p1",
      kind: "text",
      x: canonical.x,
      y: canonical.y,
      w: canonical.w,
      h: canonical.h,
      rotation: 0,
      text: "ROTATED-NEW",
      fontSize: 14,
      color: "#111827",
      align: "left",
      lineHeight: 1.2,
      replaceOriginal: canonical,
    };
    const out = await generateEditPDF(
      job({
        pages: [pageModel({ baseRotation: 90 })],
        objects: [obj],
      }),
      pdfHooks(src),
    );
    const doc = await PDFDocument.load(out);
    expect(doc.getPage(0).getRotation().angle).toBe(90);
    const texts = await extractText(out);
    expect(texts[0]).toContain("ROTATED-NEW");
    expect(texts[0]).not.toContain("ROTATED-OLD");
  });

describe("MuPDF additional coverage", () => {
  it("converts MuPDF color arrays to hex", () => {
    expect(colorToHex([0.5])).toBe("#808080");
    expect(colorToHex([1, 0, 0])).toBe("#ff0000");
    expect(colorToHex([0, 0, 0, 0])).toBe("#ffffff");
    expect(colorToHex([0, 0, 0, 1])).toBe("#000000");
    expect(colorToHex(undefined)).toBe("#111827");
    expect(colorToHex([])).toBe("#111827");
  });

  it("returns no lines for a blank page", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 300]);
    const bytes = await doc.save();
    expect(extractSourceLinesFromBytes(bytes, 0)).toEqual([]);
  });

  it("keeps image and vector resources while removing original text", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([300, 400]);
    page.drawRectangle({ x: 10, y: 10, width: 80, height: 40, color: rgb(1, 0, 0) });
    const img = await doc.embedPng(Buffer.from(PNG_1X1, "base64"));
    page.drawImage(img, { x: 200, y: 300, width: 40, height: 40 });
    page.drawText("REMOVE-ME", { x: 20, y: 360, size: 14, font });
    const src = await doc.save();
    const line = findLine(extractSourceLinesFromBytes(src, 0), "REMOVE-ME");
    const out = applyRedactionGroups(src, [
      { pageIndex: 0, baseRotation: 0, rects: [line.rect] },
    ]);
    const reloaded = await PDFDocument.load(out);
    expect(extractSourceLinesFromBytes(out, 0).map((l) => l.text)).not.toContain("REMOVE-ME");
    const resources = reloaded.getPage(0).node.Resources();
    expect(resources?.lookup(PDFName.of("XObject"))).toBeTruthy();
    const ops = decodePageContent(reloaded, 0);
    expect(ops).toContain("1 0 0 rg");
    expect(ops).toContain("Do");
  });

  it("handles multiple redaction rects and pages in one pass", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let p = 0; p < 2; p++) {
      const page = doc.addPage([300, 400]);
      page.drawText(`PAGE-${p}-OLD`, { x: 20, y: 360, size: 14, font });
      page.drawText(`PAGE-${p}-KEEP`, { x: 20, y: 320, size: 14, font });
    }
    const src = await doc.save();
    const l0 = findLine(extractSourceLinesFromBytes(src, 0), "PAGE-0-OLD");
    const l1 = findLine(extractSourceLinesFromBytes(src, 1), "PAGE-1-OLD");
    const out = applyRedactionGroups(src, [
      { pageIndex: 0, baseRotation: 0, rects: [l0.rect] },
      { pageIndex: 1, baseRotation: 0, rects: [l1.rect] },
    ]);
    const texts0 = extractSourceLinesFromBytes(out, 0).map((l) => l.text);
    const texts1 = extractSourceLinesFromBytes(out, 1).map((l) => l.text);
    expect(texts0).toContain("PAGE-0-KEEP");
    expect(texts0).not.toContain("PAGE-0-OLD");
    expect(texts1).toContain("PAGE-1-KEEP");
    expect(texts1).not.toContain("PAGE-1-OLD");
  });

  it("replaces text while reordering pages and in extract mode", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p0 = doc.addPage([300, 400]);
    p0.drawText("OLD-ONE", { x: 20, y: 360, size: 14, font });
    const p1 = doc.addPage([300, 400]);
    p1.drawText("OLD-TWO", { x: 20, y: 360, size: 14, font });
    const src = await doc.save();
    const old1 = findLine(extractSourceLinesFromBytes(src, 0), "OLD-ONE");
    const old2 = findLine(extractSourceLinesFromBytes(src, 1), "OLD-TWO");
    const replacement = (id: string, pageId: string, rect: typeof old1.rect, text: string): EditObject => ({
      id,
      pageId,
      kind: "text",
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h,
      rotation: 0,
      text,
      fontSize: 14,
      color: "#111827",
      align: "left",
      lineHeight: 1.2,
      replaceOriginal: rect,
    });
    const objects = [
      replacement("r1", "p1", old1.rect, "NEW-ONE"),
      replacement("r2", "p2", old2.rect, "NEW-TWO"),
    ];
    const reordered: EditPage[] = [
      pageModel({ id: "p2", sourceIndex: 1 }),
      pageModel({ id: "p1", sourceIndex: 0 }),
    ];
    const out = await generateEditPDF(job({ pages: reordered, objects }), pdfHooks(src));
    const texts = await extractText(out);
    expect(texts[0]).toContain("NEW-TWO");
    expect(texts[0]).not.toContain("OLD-TWO");
    expect(texts[1]).toContain("NEW-ONE");
    expect(texts[1]).not.toContain("OLD-ONE");

    const extracted = await generateEditPDF(
      job({ mode: "extract", pages: [reordered[0]!], objects }),
      pdfHooks(src),
    );
    const extDoc = await PDFDocument.load(extracted);
    expect(extDoc.getPageCount()).toBe(1);
    const extText = (await extractText(extracted))[0]!;
    expect(extText).toContain("NEW-TWO");
    expect(extText).not.toContain("OLD-TWO");
  });

  it("reports a readable error for encrypted PDFs", async () => {
    const bytes = makeEncryptedPDF();
    expect(() => extractSourceLinesFromBytes(bytes, 0)).toThrow();
    let message = "";
    try {
      applyRedactionGroups(bytes, [
        { pageIndex: 0, baseRotation: 0, rects: [{ x: 0, y: 0, w: 0.1, h: 0.1 }] },
      ]);
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toMatch(/加密|password|encrypt/i);
  });
});

function decodePageContent(doc: PDFDocument, index: number): string {
  const page = doc.getPage(index);
  const contents = page.node.Contents();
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
});
