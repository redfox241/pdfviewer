export type TextMeasure = (text: string, fontSize: number) => number;

export interface TextLayoutOptions {
  fontSize: number;
  lineHeight: number;
  maxWidth: number;
  measure: TextMeasure;
}

export interface TextLayout {
  lines: string[];
  width: number;
  height: number;
  lineHeight: number;
}

function isCjk(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20000 && code <= 0x2ffff)
  );
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\u3000";
}

interface Token {
  text: string;
  space: boolean;
}

function tokenize(paragraph: string): Token[] {
  const tokens: Token[] = [];
  let word = "";
  const flushWord = () => {
    if (word) {
      tokens.push({ text: word, space: false });
      word = "";
    }
  };
  for (const ch of Array.from(paragraph)) {
    if (isSpace(ch)) {
      flushWord();
      tokens.push({ text: ch, space: true });
    } else if (isCjk(ch)) {
      flushWord();
      tokens.push({ text: ch, space: false });
    } else {
      word += ch;
    }
  }
  flushWord();
  return tokens;
}

function splitOversized(token: string, measure: (s: string) => number, maxWidth: number): string[] {
  const pieces: string[] = [];
  let part = "";
  for (const ch of Array.from(token)) {
    const next = part + ch;
    if (part && measure(next) > maxWidth) {
      pieces.push(part);
      part = ch;
    } else {
      part = next;
    }
  }
  if (part) pieces.push(part);
  return pieces;
}

/**
 * Greedy line breaker shared by the editor preview and the PDF exporter.
 * CJK characters break per character, Latin words break on spaces; words
 * wider than the box are split character by character. Explicit newlines are
 * preserved.
 */
export function wrapTextWithMeasure(text: string, opts: TextLayoutOptions): string[] {
  const { fontSize, maxWidth, measure } = opts;
  const widthLimit = Math.max(1, maxWidth);
  const measureAt = (s: string) => measure(s, fontSize);
  const out: string[] = [];

  for (const paragraph of text.split(/\r?\n/)) {
    if (!paragraph) {
      out.push("");
      continue;
    }
    let line = "";
    const pushLine = () => {
      out.push(line.replace(/\s+$/g, ""));
      line = "";
    };
    for (const token of tokenize(paragraph)) {
      if (token.space) {
        if (!line) continue;
        if (measureAt(line + token.text) <= widthLimit) {
          line += token.text;
        } else {
          pushLine();
        }
        continue;
      }
      const candidate = line + token.text;
      if (measureAt(candidate) <= widthLimit) {
        line = candidate;
        continue;
      }
      if (line) {
        pushLine();
      }
      if (measureAt(token.text) <= widthLimit) {
        line = token.text;
        continue;
      }
      const pieces = splitOversized(token.text, measureAt, widthLimit);
      for (let i = 0; i < pieces.length; i++) {
        if (i < pieces.length - 1) out.push(pieces[i]!);
        else line = pieces[i]!;
      }
    }
    out.push(line.replace(/\s+$/g, ""));
  }
  return out.length ? out : [""];
}

export function computeTextLayout(text: string, opts: TextLayoutOptions): TextLayout {
  const lines = wrapTextWithMeasure(text, opts);
  const lineHeight = opts.fontSize * opts.lineHeight;
  const width = lines.reduce((max, line) => Math.max(max, opts.measure(line, opts.fontSize)), 0);
  return {
    lines,
    width,
    height: Math.max(1, lines.length) * lineHeight,
    lineHeight,
  };
}

export function lineOffset(
  text: string,
  align: "left" | "center" | "right",
  boxWidth: number,
  fontSize: number,
  measure: TextMeasure,
): number {
  const width = measure(text, fontSize);
  if (align === "center") return Math.max(0, (boxWidth - width) / 2);
  if (align === "right") return Math.max(0, boxWidth - width);
  return 0;
}
