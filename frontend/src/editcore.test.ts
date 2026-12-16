import { describe, expect, it } from "vitest";
import {
  A4_HEIGHT,
  A4_WIDTH,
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
  editFileName,
  extractPages,
  hitTestObjects,
  insertionIndex,
  insertPages,
  isIdentityPageList,
  moveObject,
  movePage,
  nudgeObject,
  objectMatrix,
  pageDisplaySize,
  pointInObject,
  rotatePages,
  selectPageIds,
  sendObjectToBack,
  totalPageRotation,
  transformLocalPoint,
  type ObjectMatrix,
} from "./editcore";
import type { EditObject, EditPage, EditSnapshot } from "./edit-types";

function page(id: string, overrides: Partial<EditPage> = {}): EditPage {
  return {
    id,
    kind: "original",
    sourceIndex: Number(id.replace(/\D/g, "")) || 0,
    rotationDelta: 0,
    baseWidth: 300,
    baseHeight: 400,
    baseRotation: 0,
    ...overrides,
  };
}

const snap = (): EditSnapshot => ({
  pages: [page("p1"), page("p2"), page("p3")],
  objects: [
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
    {
      id: "o2",
      pageId: "p2",
      kind: "whiteout",
      x: 0.3,
      y: 0.3,
      w: 0.2,
      h: 0.2,
      rotation: 0,
      color: "#000",
    },
  ],
});

describe("canonical <-> display geometry", () => {
  it("maps corners for every page rotation", () => {
    const corners = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];
    expect(corners.map((p) => canonicalPointToDisplay(p, 0))).toEqual(corners);
    expect(canonicalPointToDisplay({ x: 0, y: 0 }, 90)).toEqual({ x: 1, y: 0 });
    expect(canonicalPointToDisplay({ x: 0, y: 0 }, 180)).toEqual({ x: 1, y: 1 });
    expect(canonicalPointToDisplay({ x: 0, y: 0 }, 270)).toEqual({ x: 0, y: 1 });
    for (const rot of [0, 90, 180, 270, -90, 450]) {
      for (const p of corners) {
        const d = canonicalPointToDisplay(p, rot);
        const back = displayPointToCanonical(d, rot);
        expect(back.x).toBeCloseTo(p.x, 9);
        expect(back.y).toBeCloseTo(p.y, 9);
      }
    }
  });

  it("normalizes intrinsic and delta rotation combinations", () => {
    expect(totalPageRotation(page("p1", { baseRotation: 90, rotationDelta: 270 }))).toBe(0);
    expect(totalPageRotation(page("p1", { baseRotation: 270, rotationDelta: 90 }))).toBe(0);
    expect(totalPageRotation(page("p1", { baseRotation: 0, rotationDelta: 450 }))).toBe(90);
    expect(totalPageRotation(page("p1", { baseRotation: 0, rotationDelta: -90 }))).toBe(270);
    expect(pageDisplaySize(page("p1", { baseWidth: 300, baseHeight: 400, rotationDelta: 90 }))).toEqual({
      width: 400,
      height: 300,
    });
    expect(pageDisplaySize(page("p1", { baseRotation: 180 }))).toEqual({ width: 300, height: 400 });
  });

  it("rotates rectangles and respects object rotation in hit testing", () => {
    const rotated = canonicalRectToDisplay({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, 90);
    expect(rotated.x).toBeCloseTo(0.4, 9);
    expect(rotated.y).toBeCloseTo(0.1, 9);
    expect(rotated.w).toBeCloseTo(0.4, 9);
    expect(rotated.h).toBeCloseTo(0.3, 9);
    const pageModel = page("p1", { baseWidth: 200, baseHeight: 200 });
    const obj: EditObject = {
      id: "o",
      pageId: "p1",
      kind: "whiteout",
      x: 0.4,
      y: 0.4,
      w: 0.4,
      h: 0.1,
      rotation: 90,
      color: "#fff",
    };
    // Rotation 90 turns the wide horizontal box into a narrow vertical box.
    expect(pointInObject(obj, { x: 0.6, y: 0.6 }, pageModel)).toBe(true);
    expect(pointInObject(obj, { x: 0.6, y: 0.5 }, pageModel)).toBe(true);
    expect(pointInObject(obj, { x: 0.6, y: 0.2 }, pageModel)).toBe(false);
    expect(pointInObject(obj, { x: 0.75, y: 0.6 }, pageModel)).toBe(false);
  });

  it("builds a PDF object matrix with a non-zero crop origin", () => {
    const obj = { x: 0.25, y: 0.25, w: 0.5, h: 0.5, rotation: 0 };
    const box = { x: 20, y: 30, width: 320, height: 430, rotation: 0 };
    const m = objectMatrix(obj, box);
    expect(m.width).toBe(160);
    expect(m.height).toBe(215);
    expect(m.center.x).toBeCloseTo(20 + 0.5 * 320, 9);
    expect(m.center.y).toBeCloseTo(30 + 0.5 * 430, 9);
    const topLeft = transformLocalPoint(m, -m.width / 2, m.height / 2);
    expect(topLeft.x).toBeCloseTo(180 - 80, 9);
    expect(topLeft.y).toBeCloseTo(245 + 107.5, 9);

    const rotated = objectMatrix({ ...obj, rotation: 90 }, box);
    const right = transformLocalPoint(rotated, rotated.width / 2, 0);
    const center = rotated.center;
    // Positive visual clockwise rotation maps local +x to PDF -y.
    expect(right.x).toBeCloseTo(center.x, 9);
    expect(right.y).toBeCloseTo(center.y - rotated.width / 2, 9);
    const topRight = transformLocalPoint(rotated, 40, 50);
    expect(topRight.x).toBeCloseTo(center.x + 50, 9);
    expect(topRight.y).toBeCloseTo(center.y - 40, 9);
  });

  it("clamps and moves objects including nudges", () => {
    const pageModel = page("p1");
    const base: EditObject = {
      id: "o",
      pageId: "p1",
      kind: "whiteout",
      x: 0.9,
      y: 0.9,
      w: 0.5,
      h: 0.5,
      rotation: 0,
      color: "#fff",
    };
    expect(clampObject(base, pageModel)).toMatchObject({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
    const tiny = clampObject({ ...base, x: -1, y: -1, w: 0.0001, h: 0.0001 }, pageModel);
    expect(tiny.x).toBe(0);
    expect(tiny.y).toBe(0);
    expect(tiny.w).toBeCloseTo(12 / 300, 9);
    expect(tiny.h).toBeCloseTo(12 / 400, 9);
    const moved = moveObject({ ...base, x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, -0.15, 0.0075, pageModel);
    expect(moved.x).toBe(0);
    expect(moved.y).toBeCloseTo(0.1075, 9);
    const nudged = nudgeObject({ ...base, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }, 3, 4, pageModel);
    expect(nudged.x).toBeCloseTo(0.51, 9);
    expect(nudged.y).toBeCloseTo(0.5 + 0.01, 9);
  });

  it("hit-tests overlapping objects from top to bottom", () => {
    const pageModel = page("p1");
    const snapObj: EditObject[] = [
      { id: "a", pageId: "p1", kind: "whiteout", x: 0.1, y: 0.1, w: 0.5, h: 0.5, rotation: 0, color: "#fff" },
      { id: "b", pageId: "p1", kind: "whiteout", x: 0.1, y: 0.1, w: 0.5, h: 0.5, rotation: 0, color: "#fff" },
    ];
    expect(hitTestObjects(snapObj, pageModel, { x: 0.2, y: 0.2 })?.id).toBe("b");
    expect(hitTestObjects(snapObj, pageModel, { x: 0.8, y: 0.8 })).toBeNull();
  });
});

describe("page operations", () => {
  it("deletes selected pages and their objects, refusing to delete everything", () => {
    const input = snap();
    const out = deletePages(input, ["p1", "p3"]);
    expect(out.pages.map((p) => p.id)).toEqual(["p2"]);
    expect(out.objects.map((o) => o.id)).toEqual(["o2"]);
    expect(input.pages).toHaveLength(3);
    expect(() => deletePages(input, ["p1", "p2", "p3"])).toThrow(/至少保留一页/);
  });

  it("accumulates rotation and wraps around", () => {
    let s = snap();
    for (let i = 0; i < 4; i++) s = rotatePages(s, ["p2"], 90);
    expect(s.pages.map((p) => p.rotationDelta)).toEqual([0, 0, 0]);
    s = rotatePages(s, ["p1", "p3"], 90);
    expect(s.pages.map((p) => p.rotationDelta)).toEqual([90, 0, 90]);
  });

  it("reorders pages without detaching objects", () => {
    const out = movePage(snap(), 2, 0);
    expect(out.pages.map((p) => p.id)).toEqual(["p3", "p1", "p2"]);
    expect(out.objects.map((o) => o.pageId)).toEqual(["p1", "p2"]);
    expect(movePage(snap(), 1, 1).pages).toEqual(snap().pages);
    expect(movePage(snap(), 5, 0).pages).toEqual(snap().pages);
  });

  it("duplicates selected pages right after each original with fresh ids", () => {
    let n = 0;
    const out = duplicatePages(snap(), ["p1", "p3"], () => `copy${++n}`);
    expect(out.pages.map((p) => `${p.id}:${p.sourceIndex}`)).toEqual([
      "p1:1",
      "copy1:1",
      "p2:2",
      "p3:3",
      "copy2:3",
    ]);
    expect(out.objects).toHaveLength(2);
  });

  it("inserts blank and external pages at explicit positions", () => {
    const s = snap();
    const blank = createBlankPage("blank", page("ref", { baseWidth: 300, baseHeight: 400, rotationDelta: 90 }));
    expect(blank).toMatchObject({ kind: "blank", baseWidth: 400, baseHeight: 300, baseRotation: 0 });
    const emptyBlank = createBlankPage("blank2", null);
    expect(emptyBlank).toMatchObject({ baseWidth: A4_WIDTH, baseHeight: A4_HEIGHT });
    const ext = createDefaultPage("ext", "external", 2, { baseWidth: 500, baseHeight: 700, baseRotation: 90 }, "src");
    const out = insertPages(s, [blank, ext], 1);
    expect(out.pages.map((p) => p.id)).toEqual(["p1", "blank", "ext", "p2", "p3"]);
    expect(insertionIndex(s.pages, new Set(["p1", "p2"]), "before")).toBe(0);
    expect(insertionIndex(s.pages, new Set(["p1", "p2"]), "after")).toBe(2);
    expect(insertionIndex(s.pages, new Set(), "end")).toBe(3);
  });

  it("extracts only selected pages and their objects without mutating input", () => {
    const input = snap();
    const out = extractPages(input, ["p3", "p1"]);
    expect(out.pages.map((p) => p.id)).toEqual(["p1", "p3"]);
    expect(out.objects.map((o) => o.id)).toEqual(["o1"]);
    expect(input.pages).toHaveLength(3);
    expect(() => extractPages(input, [])).toThrow(/选择/);
    expect(() => extractPages(input, ["nope"])).toThrow(/选择/);
  });

  it("identifies untouched original page lists", () => {
    const pages = [page("p0", { sourceIndex: 0 }), page("p1", { sourceIndex: 1 })];
    expect(isIdentityPageList(pages, 2)).toBe(true);
    expect(isIdentityPageList([...pages].reverse(), 2)).toBe(false);
    expect(isIdentityPageList([pages[0]!, pages[0]!], 2)).toBe(false);
    expect(isIdentityPageList([{ ...pages[0]!, kind: "blank" }], 1)).toBe(false);
  });

  it("reorders objects to front and back", () => {
    const objs: EditObject[] = [
      { id: "a", pageId: "p", kind: "whiteout", x: 0, y: 0, w: 0.1, h: 0.1, rotation: 0, color: "#fff" },
      { id: "b", pageId: "p", kind: "whiteout", x: 0, y: 0, w: 0.1, h: 0.1, rotation: 0, color: "#fff" },
      { id: "c", pageId: "p", kind: "whiteout", x: 0, y: 0, w: 0.1, h: 0.1, rotation: 0, color: "#fff" },
    ];
    expect(bringObjectToFront(objs, "a").map((o) => o.id)).toEqual(["b", "c", "a"]);
    expect(sendObjectToBack(objs, "c").map((o) => o.id)).toEqual(["c", "a", "b"]);
    expect(sendObjectToBack(objs, "a")).toBe(objs);
  });

  it("creates text objects clamped inside the page", () => {
    const p = page("p1");
    const obj = createTextObject("t", p, { x: 0.99, y: 0.99 });
    expect(obj.kind).toBe("text");
    expect(obj.x).toBeGreaterThanOrEqual(0);
    expect(obj.x + obj.w).toBeLessThanOrEqual(1 + 1e-9);
    expect(obj.y + obj.h).toBeLessThanOrEqual(1 + 1e-9);
  });
});

describe("page selection model", () => {
  const pages = [{ id: "p1" }, { id: "p2" }, { id: "p3" }, { id: "p4" }];
  it("selects single pages and resets the anchor", () => {
    expect(selectPageIds(pages, ["p1", "p2"], "p3")).toEqual({ selected: ["p3"], anchor: "p3" });
  });
  it("toggles with ctrl/cmd and keeps document order", () => {
    expect(selectPageIds(pages, ["p1"], "p3", { toggle: true }).selected).toEqual(["p1", "p3"]);
    expect(selectPageIds(pages, ["p1", "p3"], "p1", { toggle: true }).selected).toEqual(["p3"]);
  });
  it("selects ranges with shift regardless of direction", () => {
    expect(selectPageIds(pages, ["p2"], "p4", { range: true, anchorId: "p2" })).toEqual({
      selected: ["p2", "p3", "p4"],
      anchor: "p2",
    });
    expect(selectPageIds(pages, ["p4"], "p2", { range: true, anchorId: "p4" }).selected).toEqual([
      "p2",
      "p3",
      "p4",
    ]);
  });
  it("ignores unknown clicked ids and filters stale selections", () => {
    expect(selectPageIds(pages, ["p1", "gone"], "missing")).toEqual({ selected: ["p1"], anchor: "missing" });
  });
});

describe("file naming", () => {
  it("derives edited and extracted names", () => {
    expect(editFileName("book.pdf", "save")).toBe("book-edited.pdf");
    expect(editFileName("book.PDF", "extract")).toBe("book-提取.pdf");
    expect(editFileName("report", "save")).toBe("report-edited.pdf");
    expect(editFileName("我的 报告.final.pdf", "extract")).toBe("我的 报告.final-提取.pdf");
    expect(editFileName("", "save")).toBe("文档-edited.pdf");
    expect(editFileName(" .pdf ", "extract")).toBe("文档-提取.pdf");
  });
});

// keep type import used in strict builds
export type _MatrixAlias = ObjectMatrix;
