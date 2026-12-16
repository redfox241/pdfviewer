import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractSourcePageLines } from "./sourceTextCore";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function sourcePDF(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 400]);
  page.drawText("SOURCE-WRAPPER", { x: 20, y: 360, size: 14, font });
  return doc.save();
}

describe("sourceTextCore worker core", () => {
  it("fetches a PDF once and extracts lines for a page", async () => {
    const bytes = await sourcePDF();
    const fetchMock = vi.fn(async () => new Response(bytes as unknown as BodyInit));
    vi.stubGlobal("fetch", fetchMock);
    const lines = await extractSourcePageLines("mem://source-wrapper", 0);
    expect(lines.map((l) => l.text)).toContain("SOURCE-WRAPPER");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const again = await extractSourcePageLines("mem://source-wrapper", 0);
    expect(again.map((l) => l.text)).toContain("SOURCE-WRAPPER");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces fetch failures with a readable message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 404 })),
    );
    await expect(extractSourcePageLines("mem://missing-wrapper", 0)).rejects.toThrow(
      /读取 PDF 失败（HTTP 404）/,
    );
  });
});
