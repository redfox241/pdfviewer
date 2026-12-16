import { clamp, normRot, rotatePoint, rotateQuad, type Point, type Quad } from "./model";
import type { PdfPageBox } from "./printcore";
import type {
  EditObject,
  EditPage,
  EditSnapshot,
  TextObject,
  EditTool,
} from "./edit-types";

export const MIN_OBJECT_PT = 12;
export const A4_WIDTH = 595;
export const A4_HEIGHT = 842;
export const DEFAULT_FONT_SIZE = 16;

export function totalPageRotation(page: Pick<EditPage, "baseRotation" | "rotationDelta">): number {
  return normRot(page.baseRotation + page.rotationDelta);
}

export function pageDisplaySize(page: Pick<EditPage, "baseWidth" | "baseHeight" | "baseRotation" | "rotationDelta">): {
  width: number;
  height: number;
} {
  const swap = totalPageRotation(page) % 180 !== 0;
  return swap
    ? { width: page.baseHeight, height: page.baseWidth }
    : { width: page.baseWidth, height: page.baseHeight };
}

/** Canonical normalized point (unrotated crop box) -> displayed normalized point. */
export function canonicalPointToDisplay(p: Point, rotation: number): Point {
  return rotatePoint(p, normRot(rotation));
}

export function displayPointToCanonical(p: Point, rotation: number): Point {
  return rotatePoint(p, normRot(-rotation));
}

export function canonicalRectToDisplay(q: Quad, rotation: number): Quad {
  return rotateQuad(q, normRot(rotation));
}

export function rotateVector(v: Point, deg: number): Point {
  switch (normRot(deg)) {
    case 90:
      return { x: -v.y, y: v.x };
    case 180:
      return { x: -v.x, y: -v.y };
    case 270:
      return { x: v.y, y: -v.x };
    default:
      return { x: v.x, y: v.y };
  }
}

export function displayVectorToCanonical(v: Point, rotation: number): Point {
  return rotateVector(v, -rotation);
}

export function canonicalVectorToDisplay(v: Point, rotation: number): Point {
  return rotateVector(v, rotation);
}

export interface ObjectMatrix {
  width: number;
  height: number;
  center: { x: number; y: number };
  /** PDF affine matrix [a b c d e f] for local centered coordinates. */
  matrix: [number, number, number, number, number, number];
}

/**
 * Computes the PDF transform for an object stored in canonical normalized
 * coordinates. Local coordinates are centered on the object, y-up (PDF space).
 * Positive object rotation is clockwise visually, i.e. negative in PDF math.
 */
export function objectMatrix(
  obj: Pick<EditObject, "x" | "y" | "w" | "h" | "rotation">,
  box: PdfPageBox,
): ObjectMatrix {
  const width = obj.w * box.width;
  const height = obj.h * box.height;
  const cx = box.x + (obj.x + obj.w / 2) * box.width;
  const cy = box.y + (1 - (obj.y + obj.h / 2)) * box.height;
  const rad = (normRot(obj.rotation) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // Rotate clockwise visually in a y-up PDF space.
  return {
    width,
    height,
    center: { x: cx, y: cy },
    matrix: [cos, -sin, sin, cos, cx, cy],
  };
}

export function transformLocalPoint(m: ObjectMatrix, x: number, y: number): Point {
  const [a, b, c, d, e, f] = m.matrix;
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

export function pointInObject(
  obj: Pick<EditObject, "x" | "y" | "w" | "h" | "rotation">,
  canonicalPoint: Point,
  page: Pick<EditPage, "baseWidth" | "baseHeight">,
): boolean {
  const W = page.baseWidth;
  const H = page.baseHeight;
  const px = canonicalPoint.x * W;
  const py = canonicalPoint.y * H;
  const cx = (obj.x + obj.w / 2) * W;
  const cy = (obj.y + obj.h / 2) * H;
  const dx = px - cx;
  const dy = py - cy;
  const theta = (normRot(obj.rotation) * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  // Inverse of the visual-clockwise rotation in y-down coordinates.
  const u = dx * cos + dy * sin;
  const v = -dx * sin + dy * cos;
  return Math.abs(u) <= (obj.w * W) / 2 + 1e-9 && Math.abs(v) <= (obj.h * H) / 2 + 1e-9;
}

export function hitTestObjects(
  objects: EditObject[],
  page: Pick<EditPage, "id" | "baseWidth" | "baseHeight">,
  canonicalPoint: Point,
): EditObject | null {
  for (let i = objects.length - 1; i >= 0; i--) {
    const obj = objects[i]!;
    if (obj.pageId !== page.id) continue;
    if (pointInObject(obj, canonicalPoint, page)) return obj;
  }
  return null;
}

export function minObjectSize(page: Pick<EditPage, "baseWidth" | "baseHeight">): { w: number; h: number } {
  return {
    w: Math.min(1, MIN_OBJECT_PT / Math.max(1, page.baseWidth)),
    h: Math.min(1, MIN_OBJECT_PT / Math.max(1, page.baseHeight)),
  };
}

/** Clamps size/position to the page and enforces the minimum size. */
export function clampObject<T extends EditObject>(
  obj: T,
  page: Pick<EditPage, "baseWidth" | "baseHeight">,
): T {
  const min = minObjectSize(page);
  const w = clamp(obj.w, min.w, 1);
  const h = clamp(obj.h, min.h, 1);
  const x = clamp(obj.x, 0, Math.max(0, 1 - w));
  const y = clamp(obj.y, 0, Math.max(0, 1 - h));
  return { ...obj, x, y, w, h };
}

export function moveObject<T extends EditObject>(
  obj: T,
  dxNormalized: number,
  dyNormalized: number,
  page: Pick<EditPage, "baseWidth" | "baseHeight">,
): T {
  return clampObject({ ...obj, x: obj.x + dxNormalized, y: obj.y + dyNormalized }, page);
}

/** Nudge in canonical PDF points (used by arrow keys). */
export function nudgeObject<T extends EditObject>(
  obj: T,
  dxPt: number,
  dyPt: number,
  page: Pick<EditPage, "baseWidth" | "baseHeight">,
): T {
  return moveObject(obj, dxPt / Math.max(1, page.baseWidth), dyPt / Math.max(1, page.baseHeight), page);
}

export function findPageIndex(pages: EditPage[], pageId: string): number {
  return pages.findIndex((p) => p.id === pageId);
}

export function createTextObject(
  id: string,
  page: Pick<EditPage, "id" | "baseWidth" | "baseHeight">,
  canonicalPoint: Point,
): TextObject {
  const w = clamp(160 / Math.max(1, page.baseWidth), 0.08, 0.8);
  const h = clamp((DEFAULT_FONT_SIZE * 1.3) / Math.max(1, page.baseHeight), 0.02, 0.8);
  return clampObject(
    {
      id,
      pageId: page.id,
      kind: "text",
      x: canonicalPoint.x - w / 2,
      y: canonicalPoint.y - h / 2,
      w,
      h,
      rotation: 0,
      text: "输入文字",
      fontSize: DEFAULT_FONT_SIZE,
      color: "#111827",
      align: "left",
      lineHeight: 1.3,
      fontFamily: "noto-sans",
      fontStyle: "regular",
    },
    page,
  );
}

export function createDefaultPage(
  id: string,
  kind: "original" | "external" | "blank",
  sourceIndex: number,
  size: { baseWidth: number; baseHeight: number; baseRotation: number },
  sourceKey?: string,
): EditPage {
  return {
    id,
    kind,
    sourceIndex,
    sourceKey,
    rotationDelta: 0,
    baseWidth: size.baseWidth,
    baseHeight: size.baseHeight,
    baseRotation: size.baseRotation,
    blankWidth: kind === "blank" ? size.baseWidth : undefined,
    blankHeight: kind === "blank" ? size.baseHeight : undefined,
  };
}

export function createBlankPage(id: string, reference: EditPage | null): EditPage {
  const size = reference
    ? pageDisplaySize(reference)
    : { width: A4_WIDTH, height: A4_HEIGHT };
  return {
    id,
    kind: "blank",
    sourceIndex: 0,
    rotationDelta: 0,
    blankWidth: size.width,
    blankHeight: size.height,
    baseWidth: size.width,
    baseHeight: size.height,
    baseRotation: 0,
  };
}

// ------------------------------------------------------------- page operations

export function deletePages(snapshot: EditSnapshot, pageIds: Iterable<string>): EditSnapshot {
  const remove = new Set(pageIds);
  if (!remove.size) return snapshot;
  const pages = snapshot.pages.filter((p) => !remove.has(p.id));
  if (!pages.length) throw new Error("至少保留一页");
  const kept = new Set(pages.map((p) => p.id));
  const objects = snapshot.objects.filter((o) => kept.has(o.pageId));
  return { pages, objects };
}

export function rotatePages(snapshot: EditSnapshot, pageIds: Iterable<string>, delta: number): EditSnapshot {
  const selected = new Set(pageIds);
  if (!selected.size) return snapshot;
  return {
    ...snapshot,
    pages: snapshot.pages.map((p) =>
      selected.has(p.id) ? { ...p, rotationDelta: normRot(p.rotationDelta + delta) } : p,
    ),
  };
}

export function movePage(snapshot: EditSnapshot, fromIndex: number, toIndex: number): EditSnapshot {
  if (
    fromIndex < 0 ||
    fromIndex >= snapshot.pages.length ||
    toIndex < 0 ||
    toIndex >= snapshot.pages.length ||
    fromIndex === toIndex
  ) {
    return snapshot;
  }
  const pages = [...snapshot.pages];
  const [moved] = pages.splice(fromIndex, 1);
  pages.splice(toIndex, 0, moved!);
  return { ...snapshot, pages };
}

export function duplicatePages(
  snapshot: EditSnapshot,
  pageIds: Iterable<string>,
  newId: () => string,
): EditSnapshot {
  const selected = new Set(pageIds);
  if (!selected.size) return snapshot;
  const pages: EditPage[] = [];
  for (const page of snapshot.pages) {
    pages.push(page);
    if (!selected.has(page.id)) continue;
    pages.push({
      ...page,
      id: newId(),
      blankWidth: page.blankWidth,
      blankHeight: page.blankHeight,
    });
  }
  return { pages, objects: snapshot.objects };
}

export function insertPages(
  snapshot: EditSnapshot,
  pages: EditPage[],
  index: number,
): EditSnapshot {
  if (!pages.length) return snapshot;
  const at = clamp(Math.round(index), 0, snapshot.pages.length);
  const next = [...snapshot.pages];
  next.splice(at, 0, ...pages);
  return { pages: next, objects: snapshot.objects };
}

export function insertionIndex(
  pages: EditPage[],
  selectedIds: Iterable<string>,
  placement: "before" | "after" | "end",
): number {
  if (placement === "end" || !pages.length) return pages.length;
  const selected = new Set(selectedIds);
  let first = -1;
  let last = -1;
  pages.forEach((p, i) => {
    if (!selected.has(p.id)) return;
    if (first < 0) first = i;
    last = i;
  });
  if (first < 0) return pages.length;
  return placement === "before" ? first : last + 1;
}

export function extractPages(snapshot: EditSnapshot, pageIds: Iterable<string>): EditSnapshot {
  const selected = new Set(pageIds);
  if (!selected.size) throw new Error("请先选择要提取的页面");
  const pages = snapshot.pages.filter((p) => selected.has(p.id));
  if (!pages.length) throw new Error("请先选择要提取的页面");
  const kept = new Set(pages.map((p) => p.id));
  return { pages, objects: snapshot.objects.filter((o) => kept.has(o.pageId)) };
}

export interface PageSelectionResult {
  selected: string[];
  anchor: string;
}

/** Thumbnail multi-select model: single, Ctrl/Cmd toggle, Shift range. */
export function selectPageIds(
  pages: Pick<EditPage, "id">[],
  current: string[],
  clickedId: string,
  opts: { toggle?: boolean; range?: boolean; anchorId?: string | null } = {},
): PageSelectionResult {
  const clickedIndex = pages.findIndex((p) => p.id === clickedId);
  if (clickedIndex < 0) return { selected: current.filter((id) => pages.some((p) => p.id === id)), anchor: opts.anchorId ?? clickedId };
  if (opts.range && opts.anchorId) {
    const anchorIndex = pages.findIndex((p) => p.id === opts.anchorId);
    if (anchorIndex >= 0) {
      const start = Math.min(anchorIndex, clickedIndex);
      const end = Math.max(anchorIndex, clickedIndex);
      return {
        selected: pages.slice(start, end + 1).map((p) => p.id),
        anchor: opts.anchorId,
      };
    }
  }
  if (opts.toggle) {
    const set = new Set(current);
    if (set.has(clickedId)) set.delete(clickedId);
    else set.add(clickedId);
    return {
      selected: pages.filter((p) => set.has(p.id)).map((p) => p.id),
      anchor: clickedId,
    };
  }
  return { selected: [clickedId], anchor: clickedId };
}

export function bringObjectToFront(objects: EditObject[], objectId: string): EditObject[] {
  const index = objects.findIndex((o) => o.id === objectId);
  if (index < 0 || index === objects.length - 1) return objects;
  const next = [...objects];
  const [obj] = next.splice(index, 1);
  next.push(obj!);
  return next;
}

export function sendObjectToBack(objects: EditObject[], objectId: string): EditObject[] {
  const index = objects.findIndex((o) => o.id === objectId);
  if (index <= 0) return objects;
  const next = [...objects];
  const [obj] = next.splice(index, 1);
  next.unshift(obj!);
  return next;
}

/** True when the page list is an untouched copy of the original document. */
export function isIdentityPageList(pages: EditPage[], originalPageCount: number): boolean {
  if (pages.length !== originalPageCount) return false;
  return pages.every((p, i) => p.kind === "original" && p.sourceIndex === i);
}

export function editFileName(name: string, kind: "save" | "extract"): string {
  const trimmed = (name ?? "").trim();
  const base = trimmed.replace(/\.pdf$/i, "").trim() || "文档";
  return kind === "extract" ? `${base}-提取.pdf` : `${base}-edited.pdf`;
}

export function toolLabel(tool: EditTool): string {
  switch (tool) {
    case "text":
      return "文字";
    case "source":
      return "改原文";
    case "image":
      return "图片";
    case "signature":
      return "签名";
    case "whiteout":
      return "遮盖";
    default:
      return "选择";
  }
}
