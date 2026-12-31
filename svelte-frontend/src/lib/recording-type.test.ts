import { describe, expect, it } from "vitest";
import { recordingType } from "./recording-type";

const only = (...types: string[]) => (t: string) => types.includes(t);

describe("recording format", () => {
  it("prefers Ogg Opus for voice, then MP4", () => {
    expect(recordingType("voice", () => true)).toBe("audio/ogg;codecs=opus");
    expect(recordingType("voice", only("audio/mp4", "audio/mp4;codecs=mp4a.40.2"))).toBe(
      "audio/mp4;codecs=mp4a.40.2",
    );
    expect(recordingType("voice", only("audio/mp4", "audio/webm"))).toBe("audio/mp4");
  });

  it("prefers H.264/AAC MP4 for video", () => {
    expect(recordingType("video", () => true)).toBe("video/mp4;codecs=avc1.42E01E,mp4a.40.2");
    expect(recordingType("video", only("video/mp4", "video/webm"))).toBe("video/mp4");
  });

  it("leaves it to the browser when none is supported", () => {
    expect(recordingType("voice", only("audio/webm"))).toBeUndefined();
    expect(recordingType("video", () => false)).toBeUndefined();
  });
});
