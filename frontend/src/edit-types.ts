import type { Annotation, DocInfo, ZoomMode } from "./model";

export type EditPageKind = "original" | "external" | "blank";

/** A logical page in the editing working copy. */
export interface EditPage {
  id: string;
  kind: EditPageKind;
  /** 0-based source page index for original/external pages. */
  sourceIndex: number;
  /** External source id (only for kind === "external"). */
  sourceKey?: string;
  /** Extra rotation applied by the user, multiple of 90 degrees. */
  rotationDelta: number;
  /** Blank page dimensions in PDF points (rotation 0). */
  blankWidth?: number;
  blankHeight?: number;
  /** Unrotated CropBox size in PDF points. */
  baseWidth: number;
  baseHeight: number;
  /** Intrinsic /Rotate of the source page. */
  baseRotation: number;
}

export interface ObjectBase {
  id: string;
  pageId: string;
  /** Normalized canonical rectangle (unrotated CropBox, top-left origin). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Object rotation clockwise in canonical view, degrees. */
  rotation: number;
}

export interface CanonicalRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type EditFontFamily = "noto-sans" | "times" | "helvetica" | "courier";
export type EditFontStyle = "regular" | "bold" | "italic" | "bold-italic";

export interface TextObject extends ObjectBase {
  kind: "text";
  text: string;
  fontSize: number;
  color: string;
  align: "left" | "center" | "right";
  lineHeight: number;
  /** Closest bundled/built-in font family; defaults to "noto-sans". */
  fontFamily?: EditFontFamily;
  fontStyle?: EditFontStyle;
  /**
   * Canonical rect of the original PDF text this object replaces. When set,
   * export first removes the original text via MuPDF redaction, then draws
   * this object as the replacement. Empty text removes the original text.
   */
  replaceOriginal?: CanonicalRect;
}

/** Raw line extracted by MuPDF; rect/angle are in display (intrinsic /Rotate) space. */
export interface RawSourceTextLine {
  text: string;
  fontSize: number;
  color: string;
  rect: CanonicalRect;
  angle: number;
  fontFamily?: EditFontFamily;
  fontStyle?: EditFontStyle;
  /** Normalized display-space baseline origin of the line's first glyph. */
  baseline?: { x: number; y: number };
}

/** Original text line in the editor's canonical (unrotated) page space. */
export interface SourceTextLine {
  text: string;
  fontSize: number;
  color: string;
  rect: CanonicalRect;
  angle: number;
  fontFamily?: EditFontFamily;
  fontStyle?: EditFontStyle;
  /** Canonical normalized baseline origin mapped from MuPDF's line origin. */
  baseline?: { x: number; y: number };
}

export interface ImageObject extends ObjectBase {
  kind: "image";
  assetId: string;
  sourceName?: string;
}

export interface SignatureObject extends ObjectBase {
  kind: "signature";
  assetId: string;
}

export interface WhiteoutObject extends ObjectBase {
  kind: "whiteout";
  color: string;
}

export type EditObject = TextObject | ImageObject | SignatureObject | WhiteoutObject;

export type EditObjectKind = EditObject["kind"];

export type EditTool = "select" | "text" | "source" | "image" | "signature" | "whiteout";

export interface EditSnapshot {
  pages: EditPage[];
  objects: EditObject[];
}

export interface EditAsset {
  mime: "image/png" | "image/jpeg";
  /** Base64 without the data URL prefix. */
  base64: string;
  width: number;
  height: number;
}

export interface EditExternalSource {
  key: string;
  info: DocInfo;
  pageSizes: { baseWidth: number; baseHeight: number; baseRotation: number }[];
}

export interface EditPDFJob {
  type?: "edit-export";
  mode: "save" | "extract";
  originalUrl: string;
  fontUrl: string;
  pages: EditPage[];
  objects: EditObject[];
  assets: Record<string, EditAsset>;
  externalSources: Record<string, { url: string }>;
  includeAnnotations: boolean;
  annotations: Annotation[];
}

export type EditPhase = "load" | "copy" | "draw" | "annotations" | "save";

export interface EditPDFHooks {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onProgress: (done: number, total: number, phase: EditPhase) => void;
}

export interface EditorState {
  mode: "read" | "edit";
  zoomMode: ZoomMode;
  scale: number;
  currentPage: number;
  pageCount: number;
}

export type EditorToolCallback = (tool: EditTool) => void;
