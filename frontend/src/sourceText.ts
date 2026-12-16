import { normRot, rotateQuad } from "./model";
import { displayPointToCanonical, displayVectorToCanonical } from "./editcore";
import type { RawSourceTextLine, SourceTextLine } from "./edit-types";

/**
 * Converts MuPDF display-space lines (intrinsic /Rotate applied, y-down) into
 * the editor's canonical unrotated page space.
 */
export function normalizeSourceLines(
  raw: RawSourceTextLine[],
  baseRotation: number,
): SourceTextLine[] {
  const rot = normRot(baseRotation);
  return raw.map((line) => {
    const rect = rotateQuad(line.rect, normRot(-rot));
    const rad = (line.angle * Math.PI) / 180;
    const vec = displayVectorToCanonical(
      { x: Math.cos(rad), y: Math.sin(rad) },
      rot,
    );
    let angle = normRot((Math.atan2(vec.y, vec.x) * 180) / Math.PI);
    if (Math.abs(angle - 360) < 0.5) angle = 0;
    const baseline = line.baseline
      ? displayPointToCanonical(line.baseline, rot)
      : undefined;
    return { ...line, rect, angle, baseline };
  });
}
