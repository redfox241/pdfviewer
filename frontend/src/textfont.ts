import type { EditFontFamily, EditFontStyle, TextObject } from "./edit-types";

/** True when the text fits in PDF StandardFonts WinAnsi (Latin-1) encoding. */
export function isWinAnsiText(text: string): boolean {
  for (const ch of Array.from(text)) {
    if ((ch.codePointAt(0) ?? 0) > 0xff) return false;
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
