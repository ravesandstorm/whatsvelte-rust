// Which format to record in. Chromium/WebView2 defaults to WebM, which
// WhatsApp phones may not play, so ask for one they do.

const PREFERRED = {
  voice: ["audio/ogg;codecs=opus", "audio/mp4;codecs=mp4a.40.2", "audio/mp4"],
  video: ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4"],
};

/** The first supported type, or undefined to leave it to the browser. */
export function recordingType(
  mode: keyof typeof PREFERRED,
  isTypeSupported: (type: string) => boolean,
): string | undefined {
  return PREFERRED[mode].find((type) => isTypeSupported(type));
}
