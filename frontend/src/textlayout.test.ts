import { describe, expect, it } from "vitest";
import { computeTextLayout, lineOffset, wrapTextWithMeasure } from "./textlayout";

/** Simple deterministic width: CJK/fullwidth = 1em, ASCII = 0.5em. */
function measure(text: string, size: number): number {
  let units = 0;
  for (const ch of Array.from(text)) {
    const code = ch.codePointAt(0) ?? 0;
    units += code >= 0x2e80 && code <= 0xffef ? 1 : 0.5;
  }
  return units * size;
}

const base = { fontSize: 10, lineHeight: 1.4, measure };

describe("text wrapping", () => {
  it("wraps CJK per character and preserves every character", () => {
    const lines = wrapTextWithMeasure("一二三四五六", { ...base, maxWidth: 40 });
    expect(lines).toEqual(["一二三四", "五六"]);
    expect(lines.join("")).toBe("一二三四五六");
  });

  it("wraps English on word boundaries and splits oversized words", () => {
    const lines = wrapTextWithMeasure("hello world again", { ...base, maxWidth: 40 });
    expect(lines).toEqual(["hello", "world", "again"]);
    const long = wrapTextWithMeasure("abcdefghij", { ...base, maxWidth: 25 });
    expect(long).toEqual(["abcde", "fghij"]);
  });

  it("handles mixed text, punctuation, explicit newlines and empty lines", () => {
    const lines = wrapTextWithMeasure("中文 abc，def\n\n尾", { ...base, maxWidth: 60 });
    expect(lines).toEqual(["中文 abc，", "def", "", "尾"]);
    expect(wrapTextWithMeasure("a\n\nb", { ...base, maxWidth: 100 })).toEqual(["a", "", "b"]);
    expect(wrapTextWithMeasure("", { ...base, maxWidth: 100 })).toEqual([""]);
  });

  it("computes lines, width and height", () => {
    const layout = computeTextLayout("中文\nabc", { ...base, maxWidth: 100 });
    expect(layout.lines).toEqual(["中文", "abc"]);
    expect(layout.width).toBe(20);
    expect(layout.lineHeight).toBe(14);
    expect(layout.height).toBe(28);
  });

  it("computes alignment offsets", () => {
    expect(lineOffset("ab", "left", 100, 10, measure)).toBe(0);
    expect(lineOffset("ab", "center", 100, 10, measure)).toBe(45);
    expect(lineOffset("ab", "right", 100, 10, measure)).toBe(90);
    expect(lineOffset("longer", "right", 5, 10, measure)).toBe(0);
  });
});
