<script lang="ts">
  import { session } from "../../lib/stores/session.svelte";
  import type { EndedReason } from "../../lib/types";

  const ENDED: Record<EndedReason, string> = {
    banned:
      "WhatsApp has temporarily banned this account. Messages can't be sent or received until the ban ends and you restart the app.",
    outdated: "WhatsApp no longer accepts this version of the app. Update it to reconnect.",
    replaced: "WhatsApp was opened with this session somewhere else. Restart the app to use it here.",
    refused: "WhatsApp refused the connection. Restart the app to try again.",
    stopped: "The connection has stopped. Restart the app to reconnect.",
  };
  /** Routine reconnects are over sooner than this, and aren't worth a flicker. */
  const DELAY_MS = 2000;

  let offline = $state(false);
  $effect(() => {
    if (session.connected) return;
    const timer = setTimeout(() => (offline = true), DELAY_MS);
    return () => {
      clearTimeout(timer);
      offline = false;
    };
  });
</script>

{#if session.ended}
  <div class="banner ended" role="alert">{ENDED[session.ended] ?? ENDED.stopped}</div>
{:else if offline}
  <div class="banner" role="status">You're offline. Reconnecting…</div>
{/if}

<style>
  .banner {
    flex-shrink: 0;
    padding: 8px 16px;
    text-align: center;
    font-size: 13.5px;
    background: var(--wa-panel-2);
    color: var(--wa-text);
    border-bottom: 1px solid var(--wa-border);
  }
  .ended {
    background: #a8322a;
    color: #fff;
  }
</style>
