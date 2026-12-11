import { describe, expect, it } from "vitest";
import {
  MAX_REFS,
  addUnread,
  classify,
  forget,
  fromLegacyCount,
  markSeen,
  merge,
  readAll,
  readIds,
  readThrough,
  seedHistory,
  type ReadState,
  type UnreadRef,
} from "./read-state";

const ref = (id: string, t: number, extra: Partial<UnreadRef> = {}): UnreadRef => ({ id, t, ...extra });
const empty: ReadState = { unread: 0 };
const of = (...refs: UnreadRef[]) => refs.reduce(addUnread, empty);
const ids = (s: ReadState) => (s.unreadRefs ?? []).map((r) => r.id);

describe("arrivals", () => {
  it("counts each message once", () => {
    const s = of(ref("a", 10), ref("a", 10), ref("b", 11));
    expect(s.unread).toBe(2);
    expect(classify(s, "a", 10)).toBe("known");
  });

  it("is sure only about messages newer than the cutoff", () => {
    const s: ReadState = { unread: 0, readUpTo: 100 };
    expect(classify(s, "x", 101)).toBe("new");
    expect(classify(s, "x", 100)).toBe("check"); // same second: ambiguous
    expect(classify(s, "x", 50)).toBe("check"); // late, or already read
    expect(classify(empty, "x", 1)).toBe("new");
  });

  it("lists a late message in time order and keeps the cutoff", () => {
    const s = addUnread({ ...of(ref("b", 200)), readUpTo: 100 }, ref("late", 50));
    expect(ids(s)).toEqual(["late", "b"]);
    expect(s.readUpTo).toBe(100);
  });

  it("bounds the list but not the count", () => {
    let s = empty;
    for (let i = 0; i < MAX_REFS + 5; i++) s = addUnread(s, ref("m" + i, i));
    expect(s.unreadRefs).toHaveLength(MAX_REFS);
    expect(ids(s)[0]).toBe("m5");
    expect(s.unread).toBe(MAX_REFS + 5);
  });
});

describe("reading here", () => {
  it("owes one receipt per message, then none", () => {
    const first = readAll(of(ref("a", 10), ref("b", 20)));
    expect(first.toAck.map((r) => r.id)).toEqual(["a", "b"]);
    expect(first.state).toMatchObject({ unread: 0, unreadRefs: [], readUpTo: 20 });
    expect(readAll(first.state).toAck).toEqual([]);
  });

  it("doesn't owe a receipt again for a message already seen on screen", () => {
    const seen = markSeen(of(ref("a", 10), ref("b", 20)), ["a"])!;
    expect(seen.toAck.map((r) => r.id)).toEqual(["a"]);
    expect(seen.state.unread).toBe(2); // the badge clears as a whole
    expect(markSeen(seen.state, ["a"])).toBeNull();
    expect(readAll(seen.state).toAck.map((r) => r.id)).toEqual(["b"]);
  });

  it("owes nothing for messages that aren't unread", () => {
    expect(markSeen(empty, ["old"])).toBeNull();
    expect(markSeen(of(ref("a", 10)), ["old"])).toBeNull();
  });

  it("never moves the cutoff back", () => {
    const s = readAll({ ...of(ref("late", 5)), readUpTo: 100 }).state;
    expect(s.readUpTo).toBe(100);
  });

  it("clears a count with no known messages", () => {
    expect(readAll({ unread: 4 }, 70).state).toMatchObject({ unread: 0, readUpTo: 70 });
    expect(readAll({ unread: 0 }).state.readUpTo).toBeUndefined();
  });
});

describe("reading on another device", () => {
  const s = of(ref("a", 10), ref("b", 20), ref("c", 20), ref("d", 30));

  it("clears up to a time, inclusive", () => {
    expect(ids(readThrough(s, 20)!)).toEqual(["d"]);
    expect(readThrough(s, 20)!.unread).toBe(1);
    expect(readThrough(s, 9)).toBeNull();
  });

  it("clears named messages and everything before, but not same-second ones", () => {
    const next = readIds(s, ["b"])!;
    expect(ids(next)).toEqual(["c", "d"]);
    expect(next.readUpTo).toBe(20);
    expect(readIds(s, ["nope"])).toBeNull();
  });

  it("raises the cutoff only to what was actually read", () => {
    // A later clock reading must not swallow a message that's still in flight.
    expect(readThrough(of(ref("a", 10)), 999)!.readUpTo).toBe(10);
  });

  it("drops the unlisted remainder, which is older", () => {
    expect(readIds({ ...s, unread: 9 }, ["a"])!.unread).toBe(3);
  });
});

describe("history sync", () => {
  const batch = [ref("a", 1), ref("b", 2), ref("c", 3), ref("d", 4)];

  it("marks the newest N unread and the rest read", () => {
    const s = seedHistory(empty, 2, batch);
    expect(ids(s)).toEqual(["c", "d"]);
    expect(classify(s, "a", 1)).toBe("check");
  });

  it("treats everything as read when nothing is reported unread", () => {
    expect(seedHistory(empty, 0, batch)).toMatchObject({ unread: 0, readUpTo: 4 });
  });

  it("gives the same answer whatever order overlapping chunks come in", () => {
    const newer = batch.slice(2);
    const older = batch.slice(0, 2);
    for (const order of [[newer, older], [older, newer], [newer, batch], [newer, newer]]) {
      const s = order.reduce((acc, chunk) => seedHistory(acc, 2, chunk), empty);
      expect(ids(s)).toEqual(["c", "d"]);
      expect(s.unread).toBe(2);
    }
  });

  it("fills in messages reported but not delivered yet", () => {
    const first = seedHistory(empty, 3, batch.slice(3));
    expect(first).toMatchObject({ unread: 3, readUpTo: undefined });
    const s = seedHistory(first, 3, batch.slice(0, 3));
    expect(ids(s)).toEqual(["b", "c", "d"]);
    expect(s.unread).toBe(3);
  });

  it("doesn't bring back a chat that was read in the meantime", () => {
    const read = readAll(seedHistory(empty, 2, batch)).state;
    expect(seedHistory(read, 2, batch).unread).toBe(0);
    expect(seedHistory(readAll({ unread: 2 }, 4).state, 2, batch).unread).toBe(0);
  });

  it("keeps a live message that beat the history", () => {
    const s = seedHistory(of(ref("live", 9)), 0, batch);
    expect(ids(s)).toEqual(["live"]);
  });
});

describe("upgrade from a plain count", () => {
  const row = (id: string, t: number, fromMe = false) => ({ ref: ref(id, t), fromMe });

  it("takes the newest N incoming", () => {
    const s = fromLegacyCount(2, [row("a", 1), row("b", 2), row("c", 3)]);
    expect(ids(s)).toEqual(["b", "c"]);
    expect(s.readUpTo).toBe(2);
  });

  it("corrects an inflated count at our own last message", () => {
    const s = fromLegacyCount(5, [row("a", 1), row("me", 2, true), row("b", 3)]);
    expect(ids(s)).toEqual(["b"]);
    expect(s.unread).toBe(1);
    expect(fromLegacyCount(3, [row("a", 1), row("me", 2, true)])).toMatchObject({
      unread: 0,
      readUpTo: 2,
    });
  });
});

describe("merge and delete", () => {
  it("unions two halves without double counting or forgetting a receipt", () => {
    const a = markSeen(of(ref("x", 5), ref("y", 6)), ["x"])!.state;
    const s = merge({ ...a, readUpTo: 3 }, { ...of(ref("x", 5), ref("z", 1)), readUpTo: 4 });
    expect(ids(s)).toEqual(["z", "x", "y"]);
    expect(s).toMatchObject({ unread: 3, readUpTo: 4 });
    expect(readAll(s).toAck.map((r) => r.id)).toEqual(["z", "y"]);
  });

  it("forgets a deleted message", () => {
    const s = of(ref("a", 1), ref("b", 2));
    expect(forget(s, "a")!.unread).toBe(1);
    expect(forget(s, "nope")).toBeNull();
  });
});
