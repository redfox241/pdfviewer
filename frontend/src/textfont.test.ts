import { describe, expect, it } from "vitest";
import {
  cssFontFamily,
  cssTextFont,
  effectiveFontFamily,
  effectiveFontStyle,
  isWinAnsiText,
  measureFontSpec,
  standardFontKey,
  standardFontName,
} from "./textfont";

describe("text font resolution", () => {
  it("detects WinAnsi vs CJK/non-Latin text", () => {
    expect(isWinAnsiText("Hello, café")).toBe(true);
    expect(isWinAnsiText("€“”‘’–—…Œœ™")).toBe(true);
    expect(isWinAnsiText("Hello 中文")).toBe(false);
    expect(isWinAnsiText("Привет")).toBe(false);
    expect(isWinAnsiText("")).toBe(true);
  });

  it("rejects control characters and unsupported cp1252 slots", () => {
    for (const text of [
      "tab\there",
      "line\nbreak",
      "carriage\rreturn",
      "\u001f",
      "\u007f",
      "\u0080",
      "\u0081",
      "\u0085",
      "\u009f",
    ]) {
      expect(isWinAnsiText(text)).toBe(false);
    }
    expect(effectiveFontFamily({ fontFamily: "helvetica", text: "line\nbreak" })).toBe("noto-sans");
  });

  it("falls back to Noto Sans for non-WinAnsi text in standard families", () => {
    expect(effectiveFontFamily({ fontFamily: "times", text: "Title" })).toBe("times");
    expect(effectiveFontFamily({ fontFamily: "times", text: "中文 Title" })).toBe("noto-sans");
    expect(effectiveFontFamily({ text: "中文" })).toBe("noto-sans");
    expect(effectiveFontFamily({ fontFamily: "helvetica", text: "Hello" })).toBe("helvetica");
    expect(effectiveFontFamily({ fontFamily: "courier", text: "code();" })).toBe("courier");
    expect(
      effectiveFontStyle({ fontFamily: "times", fontStyle: "bold-italic", text: "中文" }),
    ).toBe("regular");
    expect(
      effectiveFontStyle({ fontFamily: "times", fontStyle: "bold-italic", text: "Latin" }),
    ).toBe("bold-italic");
  });

  it("maps every standard family and style to a PDF StandardFont name", () => {
    expect(standardFontName("times", "regular")).toBe("Times-Roman");
    expect(standardFontName("times", "bold")).toBe("Times-Bold");
    expect(standardFontName("times", "italic")).toBe("Times-Italic");
    expect(standardFontName("times", "bold-italic")).toBe("Times-BoldItalic");
    expect(standardFontName("helvetica", "regular")).toBe("Helvetica");
    expect(standardFontName("helvetica", "bold")).toBe("Helvetica-Bold");
    expect(standardFontName("helvetica", "italic")).toBe("Helvetica-Oblique");
    expect(standardFontName("helvetica", "bold-italic")).toBe("Helvetica-BoldOblique");
    expect(standardFontName("courier", "regular")).toBe("Courier");
    expect(standardFontName("courier", "bold")).toBe("Courier-Bold");
    expect(standardFontName("courier", "italic")).toBe("Courier-Oblique");
    expect(standardFontName("courier", "bold-italic")).toBe("Courier-BoldOblique");
    expect(standardFontKey("times", "bold")).toBe("TimesRomanBold");
    expect(standardFontKey("helvetica", "italic")).toBe("HelveticaOblique");
    expect(standardFontKey("courier", "bold-italic")).toBe("CourierBoldOblique");
  });

  it("produces CSS descriptors and canvas measure specs", () => {
    expect(cssFontFamily("times")).toContain("Times New Roman");
    expect(cssFontFamily("courier")).toContain("Courier New");
    const bold = cssTextFont({ fontFamily: "times", fontStyle: "bold", text: "Hi" });
    expect(bold).toEqual({
      fontFamily: expect.stringContaining("Times New Roman"),
      fontWeight: "700",
      fontStyle: "normal",
    });
    const italic = cssTextFont({ fontFamily: "helvetica", fontStyle: "italic", text: "Hi" });
    expect(italic.fontWeight).toBe("400");
    expect(italic.fontStyle).toBe("italic");
    const fallback = cssTextFont({ fontFamily: "times", fontStyle: "bold-italic", text: "中文" });
    expect(fallback.fontFamily).toContain("PDFEditNoto");
    expect(fallback.fontWeight).toBe("400");
    expect(fallback.fontStyle).toBe("normal");
    expect(measureFontSpec({ fontFamily: "courier", fontStyle: "bold", text: "x" }, 12)).toContain(
      "12px",
    );
  });
});
