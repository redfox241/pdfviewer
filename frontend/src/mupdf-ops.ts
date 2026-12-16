import * as mupdf from "mupdf";
import { canonicalRectToDisplay } from "./editcore";
import type { CanonicalRect, EditFontFamily, EditFontStyle, RawSourceTextLine } from "./edit-types";

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

export function colorToHex(color: unknown): string {
  if (!Array.isArray(color) || !color.length) return "#111827";
  const values = color.map((v) => clamp01(Number(v)));
  let r = 0;
  let g = 0;
  let b = 0;
  if (values.length === 1) {
    r = g = b = values[0]!;
  } else if (values.length === 2) {
    // Not expected for RGB/gray, fall back to first component.
    r = g = b = values[0]!;
  } else if (values.length === 3) {
    [r, g, b] = [values[0]!, values[1]!, values[2]!];
  } else {
    const [c, m, y, k] = [values[0]!, values[1]!, values[2]!, values[3]!];
    r = (1 - c) * (1 - k);
    g = (1 - m) * (1 - k);
    b = (1 - y) * (1 - k);
  }
  const hex = (v: number) => Math.round(clamp01(v) * 255).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function quadToRect(quad: unknown): { x0: number; y0: number; x1: number; y1: number } | null {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i + 1 < quad.length; i += 2) {
    const x = Number(quad[i]);
    const y = Number(quad[i + 1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  if (!Number.isFinite(x0)) return null;
  return { x0, y0, x1, y1 };
}

/** Extracts text lines from an already-open MuPDF document page. */
export function extractLinesFromDoc(doc: any, pageIndex: number): RawSourceTextLine[] {
  const page = doc.loadPage(pageIndex);
  let st: any = null;
  try {
    const bounds = page.getBounds();
    const bx = bounds[0] ?? 0;
    const by = bounds[1] ?? 0;
    const bw = Math.max(1, (bounds[2] ?? 0) - bx);
    const bh = Math.max(1, (bounds[3] ?? 0) - by);
    st = page.toStructuredText({});
    const lines: RawSourceTextLine[] = [];
    let current: {
      chars: string[];
      bbox: number[] | null;
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
      size: number;
      color: string;
      angle: number;
      fontFamily: EditFontFamily;
      fontStyle: EditFontStyle;
      baseline: { x: number; y: number } | null;
      originSet: boolean;
    } | null = null;

    const finish = () => {
      if (!current) return;
      const text = current.chars.join("").replace(/\u0000/g, "");
      if (text.trim()) {
        let x0 = current.minX;
        let y0 = current.minY;
        let x1 = current.maxX;
        let y1 = current.maxY;
        if (current.bbox && current.bbox.length >= 4) {
          const b = current.bbox;
          x0 = Number.isFinite(b[0]) ? b[0]! : x0;
          y0 = Number.isFinite(b[1]) ? b[1]! : y0;
          x1 = Number.isFinite(b[2]) ? b[2]! : x1;
          y1 = Number.isFinite(b[3]) ? b[3]! : y1;
        }
        // Prefer actual glyph bounding boxes when available so the redaction
        // rectangle does not eat neighboring lines.
        if (Number.isFinite(current.minX) && current.maxX > current.minX) {
          x0 = current.minX;
          y0 = current.minY;
          x1 = current.maxX;
          y1 = current.maxY;
        }
        lines.push({
          text,
          fontSize: Math.max(4, current.size || 12),
          color: current.color,
          rect: {
            x: (x0 - bx) / bw,
            y: (y0 - by) / bh,
            w: (x1 - x0) / bw,
            h: (y1 - y0) / bh,
          },
          angle: current.angle,
          fontFamily: current.fontFamily,
          fontStyle: current.fontStyle,
          baseline: current.baseline
            ? {
                x: (current.baseline.x - bx) / bw,
                y: (current.baseline.y - by) / bh,
              }
            : undefined,
        });
      }
      current = null;
    };

    st.walk({
      beginLine: (bbox: number[] | null, _wmode: number, direction: number[] | null) => {
        let angle = 0;
        if (Array.isArray(direction) && direction.length >= 2) {
          const dx = Number(direction[0]);
          const dy = Number(direction[1]);
          const vx = Number.isFinite(dx) ? dx : 1;
          const vy = Number.isFinite(dy) ? dy : 0;
          angle = (Math.atan2(vy, vx) * 180) / Math.PI;
        }
        current = {
          chars: [],
          bbox: Array.isArray(bbox) ? bbox : null,
          minX: Infinity,
          minY: Infinity,
          maxX: -Infinity,
          maxY: -Infinity,
          size: 0,
          color: "#111827",
          angle,
          fontFamily: "helvetica",
          fontStyle: "regular",
          baseline: null,
          originSet: false,
        };
      },
      onChar: (
        ch: string,
        origin: unknown,
        font: unknown,
        size: number,
        quad: unknown,
        color: unknown,
      ) => {
        if (!current) return;
        if (!current.originSet) {
          current.originSet = true;
          if (Array.isArray(origin) && origin.length >= 2) {
            const ox = Number(origin[0]);
            const oy = Number(origin[1]);
            if (Number.isFinite(ox) && Number.isFinite(oy)) {
              current.baseline = { x: ox, y: oy };
            }
          }
          const f = font as {
            isSerif?: () => boolean;
            isMono?: () => boolean;
            isBold?: () => boolean;
            isItalic?: () => boolean;
          };
          try {
            const serif = typeof f?.isSerif === "function" ? f.isSerif() : false;
            const mono = typeof f?.isMono === "function" ? f.isMono() : false;
            const bold = typeof f?.isBold === "function" ? f.isBold() : false;
            const italic = typeof f?.isItalic === "function" ? f.isItalic() : false;
            current.fontFamily = mono ? "courier" : serif ? "times" : "helvetica";
            current.fontStyle =
              bold && italic ? "bold-italic" : bold ? "bold" : italic ? "italic" : "regular";
          } catch {
            /* keep defaults */
          }
        }
        current.chars.push(ch);
        current.size = Math.max(current.size, Number(size) || 0);
        const hex = colorToHex(color);
        if (hex !== "#000000" || current.color === "#111827") current.color = hex;
        const q = quadToRect(quad);
        if (q) {
          current.minX = Math.min(current.minX, q.x0);
          current.minY = Math.min(current.minY, q.y0);
          current.maxX = Math.max(current.maxX, q.x1);
          current.maxY = Math.max(current.maxY, q.y1);
        }
      },
      endLine: finish,
    });
    finish();
    return lines;
  } finally {
    try {
      st?.destroy?.();
    } catch {
      /* ignore */
    }
    try {
      page.destroy?.();
    } catch {
      /* ignore */
    }
  }
}

/** Opens PDF bytes with MuPDF and extracts lines for one page. */
export function extractSourceLinesFromBytes(bytes: Uint8Array, pageIndex: number): RawSourceTextLine[] {
  let doc: any = null;
  try {
    doc = mupdf.PDFDocument.openDocument(bytes);
    if (typeof doc.needsPassword === "function" && doc.needsPassword()) {
      throw new Error("暂不支持加密 PDF 的编辑");
    }
    return extractLinesFromDoc(doc, pageIndex);
  } finally {
    try {
      doc?.destroy?.();
    } catch {
      /* ignore */
    }
  }
}

export interface RedactionGroup {
  /** 0-based page index in the source PDF. */
  pageIndex: number;
  baseRotation: number;
  rects: CanonicalRect[];
}

/**
 * Truly removes the original text intersecting each rect using MuPDF
 * redactions (not a visual white box), keeping images and vector art intact.
 */
export function applyRedactionGroups(bytes: Uint8Array, groups: RedactionGroup[]): Uint8Array {
  let doc: any = null;
  try {
    doc = mupdf.PDFDocument.openDocument(bytes);
    if (typeof doc.needsPassword === "function" && doc.needsPassword()) {
      throw new Error("暂不支持加密 PDF 的编辑");
    }
    for (const group of groups) {
      if (!group.rects.length) continue;
      const page = doc.loadPage(group.pageIndex);
      try {
        const bounds = page.getBounds();
        const bx = bounds[0] ?? 0;
        const by = bounds[1] ?? 0;
        const bw = Math.max(1, (bounds[2] ?? 0) - bx);
        const bh = Math.max(1, (bounds[3] ?? 0) - by);
        for (const rect of group.rects) {
          const disp = canonicalRectToDisplay(rect, group.baseRotation);
          const x0 = bx + disp.x * bw;
          const y0 = by + disp.y * bh;
          const x1 = x0 + disp.w * bw;
          const y1 = y0 + disp.h * bh;
          const annot = page.createAnnotation("Redact");
          annot.setRect([x0, y0, x1, y1]);
          annot.update();
          try {
            annot.destroy?.();
          } catch {
            /* ignore */
          }
        }
        // black_boxes=false, keep images/line art, remove text only.
        page.applyRedactions(false, 0, 0, 0);
        page.update();
      } finally {
        try {
          page.destroy?.();
        } catch {
          /* ignore */
        }
      }
    }
    const out = doc.saveToBuffer({});
    try {
      return new Uint8Array(out.asUint8Array());
    } finally {
      try {
        out.destroy?.();
      } catch {
        /* ignore */
      }
    }
  } finally {
    try {
      doc?.destroy?.();
    } catch {
      /* ignore */
    }
  }
}
