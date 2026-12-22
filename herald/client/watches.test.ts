import { describe, expect, it, vi } from "vitest";

import { acquireWatch, type WatchOpener, type WatchTable } from "./watches";

/** A fake opener counting observations opened and closed per source. */
function fakeOpener() {
  const opened: string[] = [];
  const closed: string[] = [];
  const fire = new Map<string, () => void>();
  const open: WatchOpener = (source, onChange) => {
    const id = String(source);
    opened.push(id);
    fire.set(id, onChange);
    return () => {
      closed.push(id);
    };
  };
  return { open, opened, closed, fire };
}

const source = (id: string) => id as never;

describe("shared agent watches", () => {
  it("opens one observation per host however many consumers hold it", () => {
    const table: WatchTable = new Map();
    const fake = fakeOpener();
    const sidebar = vi.fn();
    const screen = vi.fn();
    acquireWatch(table, "A", source("A"), sidebar, fake.open);
    acquireWatch(table, "A", source("A"), screen, fake.open);
    expect(fake.opened).toEqual(["A"]);
    fake.fire.get("A")?.();
    expect(sidebar).toHaveBeenCalledTimes(1);
    expect(screen).toHaveBeenCalledTimes(1);
  });

  it("leaves healthy hosts' observations alone when one host drops, and closes only that host", () => {
    const table: WatchTable = new Map();
    const fake = fakeOpener();
    // Sidebar and screen each hold A, B and C.
    const consumers = [0, 1].map(() =>
      ["A", "B", "C"].map((id) => ({ id, release: acquireWatch(table, id, source(id), () => undefined, fake.open) })),
    );
    // C disconnects: both consumers release C only.
    consumers.forEach((held) => held.filter((one) => one.id === "C").forEach((one) => one.release()));
    expect(fake.closed).toEqual(["C"]);
    expect(fake.opened).toEqual(["A", "B", "C"]);
    expect([...table.keys()].sort()).toEqual(["A", "B"]);
  });

  it("closes a host's observation when its last holder releases, and reopens it for a later one", () => {
    const table: WatchTable = new Map();
    const fake = fakeOpener();
    const first = acquireWatch(table, "A", source("A"), () => undefined, fake.open);
    const second = acquireWatch(table, "A", source("A"), () => undefined, fake.open);
    first();
    first();
    expect(fake.closed).toEqual([]);
    second();
    expect(fake.closed).toEqual(["A"]);
    acquireWatch(table, "A", source("A"), () => undefined, fake.open);
    expect(fake.opened).toEqual(["A", "A"]);
  });

  it("stops calling a released consumer, and isolates a throwing one", () => {
    const table: WatchTable = new Map();
    const fake = fakeOpener();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const gone = vi.fn();
    const kept = vi.fn();
    const release = acquireWatch(table, "A", source("A"), gone, fake.open);
    acquireWatch(table, "A", source("A"), () => {
      throw new Error("boom");
    }, fake.open);
    acquireWatch(table, "A", source("A"), kept, fake.open);
    release();
    fake.fire.get("A")?.();
    expect(gone).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
