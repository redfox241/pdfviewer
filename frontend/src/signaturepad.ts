import { api } from "./bridge";
import type { SignatureInfo } from "./model";

interface Points {
  x: number;
  y: number;
}

interface Stroke {
  color: string;
  width: number;
  points: Points[];
}

const PAD_W = 440;
const PAD_H = 160;

function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, ox: number, oy: number, scale: number): void {
  const pts = stroke.points;
  if (!pts.length) return;
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineWidth = stroke.width * scale;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc((pts[0]!.x - ox) * scale, (pts[0]!.y - oy) * scale, (stroke.width * scale) / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo((pts[0]!.x - ox) * scale, (pts[0]!.y - oy) * scale);
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i]!;
    const next = pts[i + 1]!;
    const mx = (p.x + next.x) / 2;
    const my = (p.y + next.y) / 2;
    ctx.quadraticCurveTo((p.x - ox) * scale, (p.y - oy) * scale, (mx - ox) * scale, (my - oy) * scale);
  }
  const last = pts[pts.length - 1]!;
  ctx.lineTo((last.x - ox) * scale, (last.y - oy) * scale);
  ctx.stroke();
}

function renderTrimmed(strokes: Stroke[]): string {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of strokes) {
    for (const p of s.points) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  if (!Number.isFinite(minX)) return "";
  const pad = 10;
  minX -= pad;
  minY -= pad;
  maxX += pad;
  maxY += pad;
  const scale = 3;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil((maxX - minX) * scale));
  canvas.height = Math.max(1, Math.ceil((maxY - minY) * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  for (const stroke of strokes) drawStroke(ctx, stroke, minX, minY, scale);
  return canvas.toDataURL("image/png");
}

/** Opens a modal signature pad + local signature library. Resolves a PNG data URL or null. */
export function openSignatureDialog(): Promise<string | null> {
  return new Promise((resolve) => {
    let result: string | null = null;
    const strokes: Stroke[] = [];
    let activeStroke: Stroke | null = null;
    let signatureList: SignatureInfo[] = [];

    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    const modal = document.createElement("div");
    modal.className = "modal signature-modal";
    modal.setAttribute("role", "dialog");
    modal.innerHTML = `
      <div class="modal-head">
        <h2>签名</h2>
        <button class="icon-btn small" data-act="close" title="关闭">✕</button>
      </div>
      <div class="modal-body">
        <div class="signature-pad-wrap">
          <canvas class="signature-pad" width="${PAD_W * 2}" height="${PAD_H * 2}"></canvas>
          <p class="print-summary muted">在框内手写签名（支持鼠标 / 触控板），插入后为透明背景。</p>
        </div>
        <div class="signature-library">
          <div class="signature-library-head">
            <span>已保存的签名</span>
            <button class="mini-btn" data-act="clear" type="button">清除笔迹</button>
          </div>
          <div class="signature-list" data-k="list"></div>
        </div>
      </div>
      <div class="modal-foot">
        <button class="modal-btn ghost" data-act="cancel" type="button">取消</button>
        <button class="modal-btn ghost" data-act="insert" type="button">插入签名</button>
        <button class="modal-btn primary" data-act="save-insert" type="button">保存并插入</button>
      </div>`;
    backdrop.append(modal);
    (document.querySelector("#modal-host") ?? document.body).append(backdrop);

    const canvas = modal.querySelector<HTMLCanvasElement>(".signature-pad")!;
    const ctx = canvas.getContext("2d")!;
    const listEl = modal.querySelector<HTMLElement>('[data-k="list"]')!;

    const close = () => {
      document.removeEventListener("keydown", onKey);
      backdrop.remove();
      resolve(result);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    document.addEventListener("keydown", onKey);
    modal.querySelector('[data-act="close"]')?.addEventListener("click", close);
    modal.querySelector('[data-act="cancel"]')?.addEventListener("click", close);
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) close();
    });

    const redrawPad = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(2, 0, 0, 2, 0, 0);
      for (const stroke of strokes) drawStroke(ctx, stroke, 0, 0, 1);
    };

    const pointFromEvent = (e: PointerEvent): Points => {
      const r = canvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(PAD_W, ((e.clientX - r.left) / Math.max(1, r.width)) * PAD_W)),
        y: Math.max(0, Math.min(PAD_H, ((e.clientY - r.top) / Math.max(1, r.height)) * PAD_H)),
      };
    };

    let drawing = false;
    canvas.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      drawing = true;
      canvas.setPointerCapture(e.pointerId);
      activeStroke = { color: "#111827", width: 2.6, points: [pointFromEvent(e)] };
      strokes.push(activeStroke);
      redrawPad();
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!drawing || !activeStroke) return;
      activeStroke.points.push(pointFromEvent(e));
      redrawPad();
    });
    const endStroke = () => {
      drawing = false;
      activeStroke = null;
    };
    canvas.addEventListener("pointerup", endStroke);
    canvas.addEventListener("pointercancel", endStroke);

    modal.querySelector('[data-act="clear"]')?.addEventListener("click", () => {
      strokes.length = 0;
      redrawPad();
    });

    const insertResult = (dataUrl: string) => {
      result = dataUrl;
      close();
    };

    const renderList = () => {
      listEl.innerHTML = "";
      if (!signatureList.length) {
        const empty = document.createElement("div");
        empty.className = "side-empty";
        empty.textContent = "还没有保存的签名。";
        listEl.append(empty);
        return;
      }
      for (const sig of signatureList) {
        const row = document.createElement("div");
        row.className = "signature-row";
        const img = document.createElement("img");
        img.alt = "签名";
        img.loading = "lazy";
        img.dataset.id = sig.id;
        const del = document.createElement("button");
        del.className = "mini-btn";
        del.type = "button";
        del.textContent = "删除";
        del.addEventListener("click", async (e) => {
          e.stopPropagation();
          try {
            await api.deleteSignature(sig.id);
            signatureList = signatureList.filter((s) => s.id !== sig.id);
            renderList();
          } catch {
            /* ignore */
          }
        });
        row.append(img, del);
        row.addEventListener("click", async () => {
          try {
            const dataUrl = await api.readSignature(sig.id);
            insertResult(dataUrl);
          } catch {
            /* ignore */
          }
        });
        listEl.append(row);
        void api
          .readSignature(sig.id)
          .then((url) => {
            img.src = url;
          })
          .catch(() => {
            row.remove();
          });
      }
    };

    void api
      .listSignatures()
      .then((list) => {
        signatureList = list;
        renderList();
      })
      .catch(() => renderList());

    modal.querySelector('[data-act="insert"]')?.addEventListener("click", () => {
      const dataUrl = renderTrimmed(strokes);
      if (!dataUrl) {
        listEl.scrollIntoView({ block: "nearest" });
        flashHint(modal, "请先手写签名，或从下方选择已保存签名");
        return;
      }
      insertResult(dataUrl);
    });

    modal.querySelector('[data-act="save-insert"]')?.addEventListener("click", async () => {
      const dataUrl = renderTrimmed(strokes);
      if (!dataUrl) {
        flashHint(modal, "请先手写签名，或从下方选择已保存签名");
        return;
      }
      try {
        const base64 = dataUrl.split(",")[1] ?? "";
        const saved = await api.saveSignature(base64);
        signatureList = [...signatureList, saved];
        renderList();
        insertResult(dataUrl);
      } catch (e) {
        flashHint(modal, `保存签名失败：${e instanceof Error ? e.message : String(e)}`);
      }
    });
  });
}

function flashHint(modal: HTMLElement, message: string): void {
  const old = modal.querySelector(".signature-hint");
  old?.remove();
  const hint = document.createElement("p");
  hint.className = "signature-hint";
  hint.textContent = message;
  modal.querySelector(".modal-body")?.append(hint);
  window.setTimeout(() => hint.remove(), 3000);
}
