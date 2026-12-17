import type { EditFontFamily, EditFontStyle, TextObject } from "./edit-types";

// Characters in WinAnsiEncoding outside U+0020..U+007E and U+00A0..U+00FF.
// pdf-lib maps the 0x80..0x9F slots to these code points; control characters
// (including tab/newline) and the five undefined cp1252 slots are not
// encodable by StandardFonts.
const WIN_ANSI_EXTRA = new Set(
  Array.from("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ").map((ch) => ch.codePointAt(0) ?? -1),
);

/** True when the text fits in PDF StandardFonts WinAnsi (cp1252) encoding. */
export function isWinAnsiText(text: string): boolean {
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0) ?? 0;
    const basic = (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff);
    if (!basic && !WIN_ANSI_EXTRA.has(cp)) return false;
  }
  return true;
}

/** StandardFonts cannot encode CJK; fall back to the embedded Noto font. */
export function effectiveFontFamily(
  obj: Pick<TextObject, "fontFamily" | "text">,
): EditFontFamily {
  const family = obj.fontFamily ?? "noto-sans";
  if (family !== "noto-sans" && !isWinAnsiText(obj.text)) return "noto-sans";
  return family;
}

export function effectiveFontStyle(
  obj: Pick<TextObject, "fontFamily" | "fontStyle" | "text">,
): EditFontStyle {
  const family = effectiveFontFamily(obj);
  if (family === "noto-sans") return "regular";
  return obj.fontStyle ?? "regular";
}

const STANDARD_FONT_NAMES: Record<
  Exclude<EditFontFamily, "noto-sans">,
  Record<EditFontStyle, string>
> = {
  times: {
    regular: "Times-Roman",
    bold: "Times-Bold",
    italic: "Times-Italic",
    "bold-italic": "Times-BoldItalic",
  },
  helvetica: {
    regular: "Helvetica",
    bold: "Helvetica-Bold",
    italic: "Helvetica-Oblique",
    "bold-italic": "Helvetica-BoldOblique",
  },
  courier: {
    regular: "Courier",
    bold: "Courier-Bold",
    italic: "Courier-Oblique",
    "bold-italic": "Courier-BoldOblique",
  },
};

export function standardFontName(
  family: Exclude<EditFontFamily, "noto-sans">,
  style: EditFontStyle,
): string {
  return STANDARD_FONT_NAMES[family][style];
}

const STANDARD_FONT_KEYS: Record<
  Exclude<EditFontFamily, "noto-sans">,
  Record<EditFontStyle, string>
> = {
  times: {
    regular: "TimesRoman",
    bold: "TimesRomanBold",
    italic: "TimesRomanItalic",
    "bold-italic": "TimesRomanBoldItalic",
  },
  helvetica: {
    regular: "Helvetica",
    bold: "HelveticaBold",
    italic: "HelveticaOblique",
    "bold-italic": "HelveticaBoldOblique",
  },
  courier: {
    regular: "Courier",
    bold: "CourierBold",
    italic: "CourierOblique",
    "bold-italic": "CourierBoldOblique",
  },
};

export function standardFontKey(
  family: Exclude<EditFontFamily, "noto-sans">,
  style: EditFontStyle,
): string {
  return STANDARD_FONT_KEYS[family][style];
}

export function cssFontFamily(
  family: EditFontFamily,
): string {
  switch (family) {
    case "times":
      return '"Times New Roman", Times, "Liberation Serif", serif';
    case "helvetica":
      return 'Helvetica, Arial, "Liberation Sans", sans-serif';
    case "courier":
      return '"Courier New", Courier, "Liberation Mono", monospace';
    default:
      return '"PDFEditNoto", "Noto Sans SC", sans-serif';
  }
}

export interface CssTextFont {
  fontFamily: string;
  fontWeight: string;
  fontStyle: string;
}

export function cssTextFont(obj: Pick<TextObject, "fontFamily" | "fontStyle" | "text">): CssTextFont {
  const family = effectiveFontFamily(obj);
  const style = effectiveFontStyle(obj);
  return {
    fontFamily: cssFontFamily(family),
    fontWeight: style === "bold" || style === "bold-italic" ? "700" : "400",
    fontStyle: style === "italic" || style === "bold-italic" ? "italic" : "normal",
  };
}

export function measureFontSpec(
  obj: Pick<TextObject, "fontFamily" | "fontStyle" | "text">,
  fontSize: number,
): string {
  const style = cssTextFont(obj);
  return `${style.fontStyle} ${style.fontWeight} ${fontSize}px ${style.fontFamily}`;
}
