import * as mupdf from "mupdf";
import { extractLinesFromDoc } from "./mupdf-ops";
import type { RawSourceTextLine } from "./edit-types";

let loadedUrl = "";
let doc: any = null;

async function getDoc(url: string): Promise<any> {
  if (doc && loadedUrl === url) return doc;
  try {
    doc?.destroy?.();
  } catch {
    /* ignore */
  }
  doc = null;
  loadedUrl = "";
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`读取 PDF 失败（HTTP ${res.status}）`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  doc = mupdf.PDFDocument.openDocument(bytes);
  if (typeof doc.needsPassword === "function" && doc.needsPassword()) {
    throw new Error("暂不支持加密 PDF 的编辑");
  }
  loadedUrl = url;
  return doc;
}

export async function extractSourcePageLines(
  url: string,
  pageIndex: number,
): Promise<RawSourceTextLine[]> {
  const pdf = await getDoc(url);
  return extractLinesFromDoc(pdf, pageIndex);
}
