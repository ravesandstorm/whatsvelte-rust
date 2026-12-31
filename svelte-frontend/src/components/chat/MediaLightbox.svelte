<script lang="ts">
  import { api } from "../../lib/ipc";
  import { mediaSrc } from "../../lib/media";
  import { showToast } from "../../lib/stores/toast.svelte";
  import { stepLightbox, ui } from "../../lib/stores/ui.svelte";

  // The viewer is driven entirely by ui.lightboxMedia; rendering is gated on it
  // in MainLayout, but we read it reactively here too so a change re-resolves.
  const media = $derived(ui.lightboxMedia);
  const isVideo = $derived(media?.kind === "video");
  // Instant low-res placeholder while the full media downloads.
  const thumbUrl = $derived(
    ui.lightboxThumbnail ? `data:image/jpeg;base64,${ui.lightboxThumbnail}` : null,
  );

  let src = $state<string | null>(null);
  let loadError = $state(false);
  // True once the full-resolution <img>/<video> has actually decoded — until then
  // we keep the blurred thumbnail + spinner up.
  let fullLoaded = $state(false);
  // Monotonic token so a slow resolve for a previous item can't clobber the
  // current one (more robust than comparing object identity).
  let loadGen = 0;
  let saving = $state(false);
  let saved = $state(false);

  // Zoom / pan transform (images only).
  let scale = $state(1);
  let tx = $state(0);
  let ty = $state(0);
  let dragging = $state(false);
  let startX = 0;
  let startY = 0;
  let startTx = 0;
  let startTy = 0;
  // Screen pixels per CSS pixel of the transform, captured when a drag starts.
  let dragRatio = 1;
  let imgEl: HTMLImageElement | undefined = $state();
  let overlayEl: HTMLDivElement | undefined = $state();
  // Whether the current press started on the bare backdrop, and whether it
  // turned into a drag. With pointer capture on the overlay, the click that
  // ends a pan is retargeted to the overlay itself — so "target is the
  // backdrop" alone can't tell a pan from a backdrop click.
  let downOnBackdrop = false;
  let downOnImage = false;
  let moved = false;
  const DRAG_SLOP = 4; // px of travel before a press counts as a drag

  const MIN = 1;
  const MAX = 8;
  const DOUBLE_CLICK_SCALE = 2.5;

  // Resolve the asset URL whenever the open item changes, resetting view state.
  $effect(() => {
    const m = ui.lightboxMedia;
    const gen = ++loadGen;
    src = null;
    loadError = false;
    fullLoaded = false;
    saved = false;
    scale = 1;
    tx = 0;
    ty = 0;
    dragging = false;
    if (!m) return;
    void (async () => {
      try {
        const url = await mediaSrc(m);
        if (gen === loadGen) src = url;
      } catch (e) {
        console.error("lightbox media load failed", e);
        if (gen === loadGen) loadError = true;
      }
    })();
  });

  function close() {
    ui.lightboxMedia = null;
    ui.lightboxThumbnail = null;
    ui.lightboxSet = null;
    ui.lightboxIndex = 0;
  }

  const total = $derived(ui.lightboxSet?.length ?? 0);
  const hasPrev = $derived(total > 1 && ui.lightboxIndex > 0);
  const hasNext = $derived(total > 1 && ui.lightboxIndex < total - 1);

  function onBackdropClick(e: MouseEvent) {
    // Close only for a genuine click on the empty backdrop: the press must
    // have started there (not on the image, video or toolbar) and must not
    // have been a pan.
    const closeIt = e.target === e.currentTarget && downOnBackdrop && !moved;
    downOnBackdrop = false;
    if (closeIt) close();
  }

  /** Screen pixels per CSS pixel of the translate. Not 1 when the app-wide
   * Ctrl/Cmd zoom (CSS `zoom` on <html>) is set, so pointer deltas and
   * on-screen rects have to be converted before they go into the transform. */
  function screenRatio(): number {
    if (!imgEl || !imgEl.offsetWidth) return 1;
    return imgEl.getBoundingClientRect().width / (imgEl.offsetWidth * scale) || 1;
  }

  /** Set the translate, keeping the image on screen: an axis where the image is
   * larger than the viewer can pan until its edge meets the viewer's edge; an
   * axis where it fits stays centred. Layout sizes are in the translate's own
   * CSS pixels, so the app-wide zoom needs no conversion here. */
  function panTo(x: number, y: number) {
    if (!imgEl || !overlayEl) return;
    const maxX = Math.max(0, (imgEl.offsetWidth * scale - overlayEl.clientWidth) / 2);
    const maxY = Math.max(0, (imgEl.offsetHeight * scale - overlayEl.clientHeight) / 2);
    tx = Math.min(maxX, Math.max(-maxX, x));
    ty = Math.min(maxY, Math.max(-maxY, y));
  }

  /** Zoom to `next`, keeping the image point under (clientX, clientY) fixed as
   * far as the pan limits allow. */
  function zoomTo(next: number, clientX: number, clientY: number) {
    if (next === scale || !imgEl) return;
    // Scaling is around the image's centre, which sits at the untransformed
    // centre plus the translate, so in screen pixels:
    //   t' = (P - C) - k·(P - C - t),  k = next / scale
    const z = screenRatio();
    const r = imgEl.getBoundingClientRect();
    const px = clientX - (r.left + r.width / 2 - tx * z);
    const py = clientY - (r.top + r.height / 2 - ty * z);
    const k = next / scale;
    scale = next;
    panTo((px - k * (px - tx * z)) / z, (py - k * (py - ty * z)) / z);
  }

  function onWheel(e: WheelEvent) {
    if (isVideo) return;
    e.preventDefault();
    zoomTo(
      Math.min(MAX, Math.max(MIN, scale - e.deltaY * 0.0015 * scale)),
      e.clientX,
      e.clientY,
    );
  }

  /** Double-click the image: zoom in at that point, or back out if zoomed. */
  function onDblClick(e: MouseEvent) {
    // While zoomed, pointer capture retargets the event to the overlay, so go
    // by where the press landed. Buttons bubble here too (rapid ‹ › clicks).
    if (isVideo || !downOnImage || moved || (e.target as Element).closest("button")) return;
    zoomTo(scale > MIN ? MIN : DOUBLE_CLICK_SCALE, e.clientX, e.clientY);
  }

  function onPointerDown(e: PointerEvent) {
    downOnBackdrop = e.target === e.currentTarget;
    downOnImage = e.target === imgEl;
    moved = false;
    // Only the image and backdrop pan. Capturing a press on a toolbar button
    // would steal its click.
    if (!downOnBackdrop && !downOnImage) return;
    if (isVideo || scale === MIN || e.button !== 0) return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    startTx = tx;
    startTy = ty;
    dragRatio = screenRatio();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onPointerMove(e: PointerEvent) {
    if (!dragging) return;
    if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) > DRAG_SLOP) moved = true;
    panTo(
      startTx + (e.clientX - startX) / dragRatio,
      startTy + (e.clientY - startY) / dragRatio,
    );
  }

  function onPointerUp() {
    dragging = false;
  }

  async function save() {
    if (!media || saving) return;
    saving = true;
    try {
      await api.saveMediaToDownloads(media.descriptor, media.mimetype, media.fileName);
      saved = true;
    } catch (e) {
      console.error("save to downloads failed", e);
      showToast("Couldn't save the file");
    } finally {
      saving = false;
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.stopImmediatePropagation();
      close();
    } else if (e.key === "ArrowLeft") stepLightbox(-1);
    else if (e.key === "ArrowRight") stepLightbox(1);
  }
</script>

<svelte:window onkeydown={onKey} onresize={() => panTo(tx, ty)} />

{#if media}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={overlayEl}
    class="overlay"
    class:grab={!isVideo && scale > MIN}
    class:grabbing={dragging}
    onclick={onBackdropClick}
    ondblclick={onDblClick}
    onwheel={onWheel}
    onpointerdown={onPointerDown}
    onpointermove={onPointerMove}
    onpointerup={onPointerUp}
    onpointercancel={onPointerUp}
    role="presentation"
  >
    <div class="toolbar">
      <button class="tbtn" onclick={save} disabled={saving} title="Save to Downloads">
        {saved ? "✓ Saved" : saving ? "Saving…" : "⬇ Download"}
      </button>
      <button class="tbtn close" onclick={close} aria-label="Close" title="Close (Esc)">✕</button>
    </div>

    {#if total > 1}
      <div class="counter">{ui.lightboxIndex + 1} / {total}</div>
      {#if hasPrev}
        <button
          class="nav prev"
          onclick={(e) => {
            e.stopPropagation();
            stepLightbox(-1);
          }}
          onpointerdown={(e) => e.stopPropagation()}
          aria-label="Previous">‹</button
        >
      {/if}
      {#if hasNext}
        <button
          class="nav next"
          onclick={(e) => {
            e.stopPropagation();
            stepLightbox(1);
          }}
          onpointerdown={(e) => e.stopPropagation()}
          aria-label="Next">›</button
        >
      {/if}
    {/if}

    <!-- Full-resolution media. Mounted as soon as the asset URL resolves; its
         load/error events drive the overlay below. -->
    {#if src}
      {#if isVideo}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video
          src={src}
          poster={thumbUrl ?? undefined}
          controls
          autoplay
          onloadeddata={() => (fullLoaded = true)}
          onerror={() => (loadError = true)}
        ></video>
      {:else}
        <img
          bind:this={imgEl}
          class="zoom"
          src={src}
          alt=""
          draggable="false"
          style:transform={`translate(${tx}px, ${ty}px) scale(${scale})`}
          onload={() => (fullLoaded = true)}
          onerror={() => (loadError = true)}
        />
      {/if}
    {/if}

    <!-- Overlay shown until the full media has actually decoded: blurred
         thumbnail as an instant preview, a spinner while loading, or an error. -->
    {#if !fullLoaded}
      <div class="loading">
        {#if thumbUrl}<img class="zoom placeholder" src={thumbUrl} alt="" draggable="false" />{/if}
        {#if loadError}
          <div class="msg chip">Couldn't load {isVideo ? "video" : "image"}</div>
        {:else}
          <div class="spinner"></div>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: grid;
    grid-template: 100% / 100%;
    place-items: center;
    background: rgba(0, 0, 0, 0.9);
    overflow: hidden;
    user-select: none;
  }
  .overlay.grab {
    cursor: grab;
  }
  .overlay.grabbing {
    cursor: grabbing;
  }
  .toolbar {
    position: absolute;
    top: 14px;
    right: 16px;
    display: flex;
    gap: 8px;
    z-index: 1;
  }
  .tbtn {
    border: none;
    background: rgba(0, 0, 0, 0.55);
    color: #fff;
    border-radius: 18px;
    padding: 8px 14px;
    font-size: 13px;
    line-height: 1;
    cursor: pointer;
    backdrop-filter: blur(4px);
  }
  .tbtn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.2);
  }
  .tbtn:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .counter {
    position: absolute;
    top: 20px;
    left: 50%;
    transform: translateX(-50%);
    color: #fff;
    font-size: 13px;
    background: rgba(0, 0, 0, 0.55);
    padding: 5px 12px;
    border-radius: 14px;
    z-index: 1;
  }
  .nav {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    width: 48px;
    height: 48px;
    border: none;
    border-radius: 50%;
    background: rgba(0, 0, 0, 0.55);
    color: #fff;
    font-size: 30px;
    line-height: 1;
    cursor: pointer;
    z-index: 1;
  }
  .nav:hover {
    background: rgba(255, 255, 255, 0.2);
  }
  .nav.prev {
    left: 18px;
  }
  .nav.next {
    right: 18px;
  }
  .tbtn.close {
    padding: 8px 12px;
    font-size: 15px;
  }
  .zoom {
    /* Percentages, not vw/vh: those ignore the app-wide CSS zoom and would
       overflow the viewer, leaving the media off-centre. */
    max-width: 92%;
    max-height: 92%;
    object-fit: contain;
    /* No transition while dragging/zooming would make panning feel laggy. */
    will-change: transform;
    -webkit-user-drag: none;
  }
  video {
    max-width: 92%;
    max-height: 92%;
    outline: none;
  }
  /* Overlay (blurred thumbnail + spinner/error) sitting over the full media
     until it decodes. Children stack in one centered grid cell. */
  .loading {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template: 100% / 100%;
    place-items: center;
    pointer-events: none;
  }
  .loading > * {
    grid-area: 1 / 1;
  }
  /* Low-res thumbnail shown (blurred) until the full media loads. The slight
     scale hides the blur bleeding past the edges. */
  .placeholder {
    filter: blur(14px);
    transform: scale(1.06);
  }
  .spinner {
    width: 42px;
    height: 42px;
    border: 3px solid rgba(255, 255, 255, 0.25);
    border-top-color: #fff;
    border-radius: 50%;
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .msg {
    color: var(--wa-text-muted, #aaa);
    font-size: 14px;
  }
  .chip {
    padding: 6px 14px;
    border-radius: 16px;
    background: rgba(0, 0, 0, 0.6);
    color: #fff;
  }
</style>
