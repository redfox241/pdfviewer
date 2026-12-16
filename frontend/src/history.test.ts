import { describe, expect, it } from "vitest";
import { History } from "./history";

describe("History", () => {
  it("executes commands on push and supports undo/redo/clear", () => {
    let value = 0;
    const h = new History(100);
    h.push({ do: () => { value += 1; }, undo: () => { value -= 1; } });
    h.push({ do: () => { value += 10; }, undo: () => { value -= 10; } });
    expect(value).toBe(11);
    expect(h.canUndo).toBe(true);
    expect(h.canRedo).toBe(false);
    expect(h.undo()).toBe(true);
    expect(value).toBe(1);
    expect(h.canRedo).toBe(true);
    expect(h.redo()).toBe(true);
    expect(value).toBe(11);
    // A new command clears the redo branch.
    h.undo();
    h.push({ do: () => { value += 2; }, undo: () => { value -= 2; } });
    expect(value).toBe(3);
    expect(h.canRedo).toBe(false);
    h.clear();
    expect(h.canUndo).toBe(false);
    expect(h.undo()).toBe(false);
  });

  it("drops the oldest commands beyond the limit", () => {
    let value = 0;
    const h = new History(3);
    for (let i = 0; i < 5; i++) {
      h.push({ do: () => { value += 1; }, undo: () => { value -= 1; } });
    }
    expect(value).toBe(5);
    expect(h.undo()).toBe(true);
    expect(h.undo()).toBe(true);
    expect(h.undo()).toBe(true);
    expect(h.undo()).toBe(false);
    expect(value).toBe(2);
  });
});
