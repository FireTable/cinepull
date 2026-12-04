import { describe, expect, it } from "vitest";

import {
  formatBilibiliPartLabel,
  parseBilibiliVideoRef,
  parseContentRangeHeader,
  pickBestDashTracks,
  summarizeBilibiliStreams,
} from "@/lib/engine/bilibili";
import { formatCodecLabel } from "@/lib/engine/types";

describe("bilibili native extractor helpers", () => {
  it("parses BV, av, ?p=N, and mobile bilibili video URLs while returning null for bangumi/live", () => {
    expect(parseBilibiliVideoRef("https://www.bilibili.com/video/BV1jr1kz5Ee4")).toEqual({
      bvid: "BV1jr1kz5Ee4",
      page: 1,
    });
    expect(
      parseBilibiliVideoRef("https://www.bilibili.com/video/BV1jr1kz5Ee4/?p=3&spm_id_from=333"),
    ).toEqual({
      bvid: "BV1jr1kz5Ee4",
      page: 3,
    });
    expect(parseBilibiliVideoRef("https://m.bilibili.com/video/av170001?p=2")).toEqual({
      aid: "170001",
      page: 2,
    });
    expect(parseBilibiliVideoRef("https://www.bilibili.com/bangumi/play/ep123456")).toBeNull();
    expect(parseBilibiliVideoRef("https://live.bilibili.com/12345")).toBeNull();
  });

  it("picks highest video stream under cap preferring avc1 and highest bandwidth audio", () => {
    const videos = [
      {
        id: 80,
        height: 1080,
        codecs: "hev1.1.6.L120.90",
        bandwidth: 4_000_000,
        baseUrl: "https://cdn.example.com/v1080_hevc.m4s",
      },
      {
        id: 80,
        height: 1080,
        codecs: "avc1.640032",
        bandwidth: 3_200_000,
        baseUrl: "https://cdn.example.com/v1080_avc.m4s",
      },
      {
        id: 64,
        height: 720,
        codecs: "avc1.64001f",
        bandwidth: 1_500_000,
        baseUrl: "https://cdn.example.com/v720_avc.m4s",
      },
      {
        id: 64,
        height: 720,
        codecs: "av01.0.05M.08",
        bandwidth: 1_800_000,
        baseUrl: "https://cdn.example.com/v720_av1.m4s",
      },
    ];
    const audios = [
      { id: 30216, bandwidth: 64_000, baseUrl: "https://cdn.example.com/a64.m4s" },
      { id: 30280, bandwidth: 192_000, baseUrl: "https://cdn.example.com/a192.m4s" },
    ];

    const p720 = pickBestDashTracks(videos, audios, 720);
    expect(p720.video?.baseUrl).toBe("https://cdn.example.com/v720_avc.m4s");
    expect(p720.audio?.baseUrl).toBe("https://cdn.example.com/a192.m4s");

    const p1080 = pickBestDashTracks(videos, audios, 1080);
    expect(p1080.video?.baseUrl).toBe("https://cdn.example.com/v1080_avc.m4s");
    expect(p1080.audio?.id).toBe(30280);
  });

  it("parses Bilibili Content-Range headers strictly", () => {
    expect(parseContentRangeHeader("bytes 0-1048575/5984414")).toEqual({
      start: 0,
      end: 1048575,
      total: 5984414,
    });
    expect(parseContentRangeHeader("bytes 100-50/200")).toBeNull();
    expect(parseContentRangeHeader("invalid")).toBeNull();
  });

  it("formats readable codec labels, multi-part labels, and detects anonymous 720p stream cap", () => {
    expect(formatCodecLabel("avc1.640032")).toBe("H.264");
    expect(formatCodecLabel("hev1.1.6.L120.90", "60.024")).toBe("HEVC · 60fps");
    expect(formatCodecLabel("av01.0.05M.08", 59.94)).toBe("AV1 · 60fps");
    expect(formatCodecLabel("mp4a.40.2")).toBe("AAC");
    expect(formatCodecLabel("none")).toBeUndefined();

    expect(
      formatBilibiliPartLabel(
        [
          { page: 1, part: "Intro" },
          { page: 2, part: "Deep Dive" },
        ],
        2,
      ),
    ).toBe("P2/2 · Deep Dive");
    expect(formatBilibiliPartLabel([{ page: 1, part: "Solo" }], 1)).toBeNull();

    const capped = summarizeBilibiliStreams({
      videos: [
        {
          id: 64,
          height: 720,
          codecs: "avc1.64001f",
          bandwidth: 1_500_000,
          frameRate: "60",
          baseUrl: "https://cdn.example.com/v720.m4s",
        },
      ],
      audios: [{ id: 30280, codecs: "mp4a.40.2", bandwidth: 192_000 }],
      durationSec: 120,
      dimensionHeight: 1080,
    });
    expect(capped.streamCapped).toBe(true);
    expect(capped.codecSummary).toBe("H.264 · 60fps");
    expect(capped.videoOptions[0]?.codecLabel).toBe("H.264 · 60fps");
    expect(capped.audioOptions[0]?.codecLabel).toBe("AAC");

    const uncapped = summarizeBilibiliStreams({
      videos: [
        {
          id: 80,
          height: 1080,
          codecs: "hev1.1.6.L120.90",
          bandwidth: 3_000_000,
          baseUrl: "https://cdn.example.com/v1080.m4s",
        },
      ],
      audios: [{ id: 30280, bandwidth: 192_000 }],
      durationSec: 120,
      dimensionHeight: 1080,
    });
    expect(uncapped.streamCapped).toBe(false);
    expect(uncapped.codecSummary).toBe("HEVC");
  });
});
