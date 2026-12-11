// Viewport-driven read receipts: an incoming message is acknowledged once it
// has been on screen in a focused window. Used as a Svelte action on each
// incoming bubble. Whether a receipt is owed at all is decided by the read
// state (markSeen), so bubbles of already-read messages cost nothing.

import { markSeen } from "./stores/read.svelte";

interface Tracked {
  chatJid: string;
  ids: string[];
}

const meta = new WeakMap<Element, Tracked>();
/** Bubbles on screen that haven't been reported as seen. */
const onScreen = new Set<Element>();
let observer: IntersectionObserver | null = null;

function report() {
  // Visible behind another window isn't read; the focus listener comes back.
  if (!document.hasFocus()) return;
  const byChat = new Map<string, string[]>();
  for (const el of onScreen) {
    const t = meta.get(el);
    if (t) byChat.set(t.chatJid, [...(byChat.get(t.chatJid) ?? []), ...t.ids]);
  }
  onScreen.clear();
  for (const [jid, ids] of byChat) markSeen(jid, ids);
}

function ensureObserver(): IntersectionObserver {
  if (observer) return observer;
  window.addEventListener("focus", report);
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) onScreen.add(e.target);
        else onScreen.delete(e.target);
      }
      if (onScreen.size) report();
    },
    { threshold: 0.6 },
  );
  return observer;
}

/** Svelte action: acknowledge an incoming bubble once it has been seen. `ids`
 * has several entries for an album; an empty list tracks nothing. */
export function trackRead(node: HTMLElement, params: Tracked) {
  function start(p: Tracked) {
    meta.set(node, p);
    if (p.ids.length) ensureObserver().observe(node);
  }
  function stop() {
    observer?.unobserve(node);
    onScreen.delete(node);
    meta.delete(node);
  }
  start(params);
  return {
    update(p: Tracked) {
      const prev = meta.get(node);
      if (prev?.chatJid === p.chatJid && prev.ids.join() === p.ids.join()) return;
      // An album gained a photo, or a chat was re-keyed: look again.
      stop();
      start(p);
    },
    destroy: stop,
  };
}
