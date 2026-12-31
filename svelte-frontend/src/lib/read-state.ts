// What's unread in one chat, and which read receipts are still owed.
//
// Pure functions over a small value: no stores, IPC or storage, so every rule
// is testable on its own (read-state.test.ts). stores/read.svelte.ts applies
// them to the chat list.
//
// The model is a short list of the chat's unread messages plus a cutoff:
//   - A message is unread exactly while it is in `unreadRefs`. It enters once,
//     on arrival, and leaves once, when read. A receipt is only ever produced
//     for a listed message that hasn't been acknowledged, so none repeats.
//   - `readUpTo` is the newest time at which messages have been dealt with. A
//     message at or before it that isn't listed was either read already or is
//     late (recovered after a decryption retry, with its original time). Time
//     alone can't tell those apart, so `classify` answers "check" and the
//     caller looks for a stored copy.

/** One unread message, with what a read receipt for it needs. */
export interface UnreadRef {
  id: string;
  /** Message time, epoch seconds. */
  t: number;
  /** Chat JID as the server addressed it, when it differs from the chat key. */
  chat?: string;
  /** Sender's wire JID where receipts must name one (groups, status). */
  sender?: string;
  /** Already seen on screen: no further receipt is owed for it. */
  acked?: boolean;
  /** Only a placeholder for it arrived: its sender must not be told it was
   * read. Cleared when the real message comes. */
  unreadable?: boolean;
}

export interface ReadState {
  /** Badge count. Can exceed `unreadRefs.length` when history sync reported
   * more unread messages than it delivered. */
  unread: number;
  /** Unread messages, oldest first. */
  unreadRefs?: UnreadRef[];
  /** Epoch seconds; undefined until something in the chat has been read. */
  readUpTo?: number;
}

/** Bound on the list. Past it the oldest entries still count in the badge, but
 * can no longer be acknowledged. */
export const MAX_REFS = 1000;

const refsOf = (s: ReadState): UnreadRef[] => s.unreadRefs ?? [];
const byTime = (a: UnreadRef, b: UnreadRef) => a.t - b.t;
/** Unread messages we know of only as a number. */
const unlisted = (s: ReadState) => Math.max(0, s.unread - refsOf(s).length);

function later(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  return b === undefined ? a : Math.max(a, b);
}

function state(refs: UnreadRef[], extra: number, readUpTo: number | undefined): ReadState {
  return {
    unread: refs.length + extra,
    unreadRefs: refs.length > MAX_REFS ? refs.slice(refs.length - MAX_REFS) : refs,
    readUpTo,
  };
}

/** Is an arriving message `known` (already unread), certainly `new`, or at or
 * before the cutoff and in need of a `check` against stored messages? */
export function classify(s: ReadState, id: string, t: number): "known" | "new" | "check" {
  if (refsOf(s).some((r) => r.id === id)) return "known";
  return s.readUpTo === undefined || t > s.readUpTo ? "new" : "check";
}

export function addUnread(s: ReadState, ref: UnreadRef): ReadState {
  if (refsOf(s).some((r) => r.id === ref.id)) return s;
  return state([...refsOf(s), ref].sort(byTime), unlisted(s), s.readUpTo);
}

/** Everything in the chat has been read here. `newest` is the time of the
 * chat's latest message. `toAck` are the messages a receipt is owed for. */
export function readAll(s: ReadState, newest = 0): { state: ReadState; toAck: UnreadRef[] } {
  const refs = refsOf(s);
  const upTo = Math.max(newest, refs[refs.length - 1]?.t ?? 0);
  return {
    state: state([], 0, later(s.readUpTo, upTo || undefined)),
    toAck: refs.filter((r) => !r.acked),
  };
}

/** These messages were on screen. They still count as unread (the badge clears
 * as a whole), but owe no further receipt. Null when nothing changed. */
export function markSeen(
  s: ReadState,
  ids: Iterable<string>,
): { state: ReadState; toAck: UnreadRef[] } | null {
  const want = new Set(ids);
  const toAck = refsOf(s).filter((r) => !r.acked && want.has(r.id));
  if (!toAck.length) return null;
  const seen = new Set(toAck);
  return {
    state: { ...s, unreadRefs: refsOf(s).map((r) => (seen.has(r) ? { ...r, acked: true } : r)) },
    toAck,
  };
}

/** Drop the entries matching `read`. Unlisted ones are older than every listed
 * one, so they were read too. Null when nothing matched. */
function drop(s: ReadState, read: (r: UnreadRef) => boolean): ReadState | null {
  const gone = refsOf(s).filter(read);
  if (!gone.length) return null;
  const kept = refsOf(s).filter((r) => !gone.includes(r));
  return state(kept, 0, later(s.readUpTo, gone[gone.length - 1].t));
}

/** Another of our devices read the chat through time `t` (inclusive). It also
 * sent the receipts, so none are owed. */
export function readThrough(s: ReadState, t: number): ReadState | null {
  return drop(s, (r) => r.t <= t);
}

/** Another of our devices read these messages, and so everything before them.
 * Same-second neighbours that aren't named stay unread. */
export function readIds(s: ReadState, ids: Iterable<string>): ReadState | null {
  const want = new Set(ids);
  const hit = refsOf(s).filter((r) => want.has(r.id));
  if (!hit.length) return null;
  const t = hit[hit.length - 1].t;
  return drop(s, (r) => r.t < t || want.has(r.id));
}

/** Remove one message (deleted for me). Null when it wasn't unread. */
export function forget(s: ReadState, id: string): ReadState | null {
  const refs = refsOf(s);
  const kept = refs.filter((r) => r.id !== id);
  return kept.length === refs.length ? null : state(kept, unlisted(s), s.readUpTo);
}

/** Apply a history-sync chunk reporting `count` unread, with the chunk's
 * incoming messages. Chunks overlap and arrive in any order, possibly after
 * the chat was read here, so messages at or before the cutoff stay read. */
export function seedHistory(s: ReadState, count: number, incoming: UnreadRef[]): ReadState {
  const refs = refsOf(s);
  const listed = new Set(refs.map((r) => r.id));
  const other = new Map<string, UnreadRef>();
  for (const r of incoming) if (!listed.has(r.id)) other.set(r.id, r);

  if (count <= 0) {
    const newest = Math.max(0, ...[...other.values()].map((r) => r.t));
    return newest ? { ...s, readUpTo: later(s.readUpTo, newest) } : s;
  }

  const fresh = [...other.values()].filter((r) => s.readUpTo === undefined || r.t > s.readUpTo);
  const pool = [...refs, ...fresh].sort(byTime);
  const want = Math.max(count, refs.length);
  const picked = pool.slice(Math.max(0, pool.length - want));
  if (picked.length >= want) {
    // All accounted for: whatever is older than the first unread one is read.
    return state(picked, 0, later(s.readUpTo, picked[0].t));
  }
  // Fewer messages than reported. Before any cutoff exists the rest are simply
  // not here yet; after one, the report predates what was read here.
  const extra = s.readUpTo === undefined ? want - picked.length : unlisted(s);
  return state(picked, extra, s.readUpTo);
}

/** Build the state for a chat saved by an older version, which kept only a
 * count. `stored` are its newest messages, oldest first. That count could run
 * high (repeat deliveries, chats read on the phone), so it stops at our own
 * latest message: nothing before a reply is unread. */
export function fromLegacyCount(
  count: number,
  stored: { ref: UnreadRef; fromMe: boolean }[],
): ReadState {
  const refs: UnreadRef[] = [];
  for (let i = stored.length - 1; i >= 0 && refs.length < count && !stored[i].fromMe; i--) {
    refs.push(stored[i].ref);
  }
  refs.reverse();
  return state(refs, 0, refs[0]?.t ?? stored[stored.length - 1]?.ref.t ?? 0);
}

/** Combine two halves of one conversation (LID → phone number). */
export function merge(a: ReadState, b: ReadState): ReadState {
  const refs = new Map<string, UnreadRef>();
  for (const r of [...refsOf(a), ...refsOf(b)]) {
    const prev = refs.get(r.id);
    refs.set(r.id, prev?.acked ? prev : r);
  }
  return state(
    [...refs.values()].sort(byTime),
    unlisted(a) + unlisted(b),
    later(a.readUpTo, b.readUpTo),
  );
}
