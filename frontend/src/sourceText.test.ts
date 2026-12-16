import { describe, expect, it } from "vitest";
import { canonicalPointToDisplay, canonicalRectToDisplay } from "./editcore";
import { normalizeSourceLines } from "./sourceText";
import { normRot } from "./model";
import type { RawSourceTextLine } from "./edit-types";

const raw: RawSourceTextLine = {
  text: "HELLO",
  fontSize: 14,
  color: "#000000",
  rect: { x: 0.12, y: 0.2, w: 0.3, h: 0.05 },
  angle: 0,
};

describe("normalizeSourceLines", () => {
  it("keeps display geometry unchanged at rotation 0", () => {
    const lines = normalizeSourceLines([raw], 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.rect).toEqual(raw.rect);
    expect(lines[0]!.angle).toBeCloseTo(0, 9);
    expect(lines[0]!.text).toBe("HELLO");
  });

  it("converts display rects back to canonical for all rotations and round-trips", () => {
    for (const rot of [0, 90, 180, 270]) {
      const lines = normalizeSourceLines([raw], rot);
      const back = canonicalRectToDisplay(lines[0]!.rect, rot);
      expect(back.x).toBeCloseTo(raw.rect.x, 9);
      expect(back.y).toBeCloseTo(raw.rect.y, 9);
      expect(back.w).toBeCloseTo(raw.rect.w, 9);
      expect(back.h).toBeCloseTo(raw.rect.h, 9);
    }
  });

  it("converts line direction angles with intrinsic rotation", () => {
    const vertical: RawSourceTextLine = { ...raw, angle: 90 };
    expect(normalizeSourceLines([vertical], 90)[0]!.angle).toBeCloseTo(0, 9);
    expect(normalizeSourceLines([raw], 90)[0]!.angle).toBeCloseTo(270, 9);
    expect(normalizeSourceLines([raw], 180)[0]!.angle).toBeCloseTo(180, 9);
    expect(normalizeSourceLines([raw], 270)[0]!.angle).toBeCloseTo(90, 9);
    for (const rot of [0, 90, 180, 270]) {
      for (const rawAngle of [0, 45, 90, 180, 270]) {
        const line = normalizeSourceLines([{ ...raw, angle: rawAngle }], rot)[0]!;
        expect(normRot(line.angle + rot)).toBeCloseTo(normRot(rawAngle), 6);
      }
    }
  });

  it("maps baseline origin and preserves detected font hints", () => {
    const line: RawSourceTextLine = {
      ...raw,
      fontFamily: "times",
      fontStyle: "bold-italic",
      baseline: { x: 0.11, y: 0.23 },
    };
    for (const rot of [0, 90, 180, 270]) {
      const out = normalizeSourceLines([line], rot)[0]!;
      expect(out.fontFamily).toBe("times");
      expect(out.fontStyle).toBe("bold-italic");
      expect(out.baseline).toBeDefined();
      const back = canonicalPointToDisplay(out.baseline!, rot);
      expect(back.x).toBeCloseTo(line.baseline!.x, 9);
      expect(back.y).toBeCloseTo(line.baseline!.y, 9);
    }
  });

  it("returns an empty list for pages without text", () => {
    expect(normalizeSourceLines([], 90)).toEqual([]);
  });
});
