import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  NoSubtitlesError,
  convertVttToSrt,
  extractTranscript,
  parseSubtitlesToMarkdown,
} from "@/lib/engine/transcript";

describe("transcript parser & extractor", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("strips WebVTT headers, karaoke tags, NOTE/STYLE blocks, entities, and rolling duplicates", () => {
    const vtt = `WEBVTT
Kind: captions
Language: en

STYLE
::cue { color: white; }

NOTE This comment must be ignored

00:00:01.000 --> 00:00:03.000 align:start position:0%
Hello <00:00:01.500><c>world &amp; friends</c>.

00:00:03.000 --> 00:00:05.000
Hello world &amp; friends.
Welcome to Cinepull&#39;s test!

00:00:05.000 --> 00:00:07.000
Welcome to Cinepull&#39;s test!

00:00:07.000 --> 00:00:09.000
{\\an8}Clean output works &quot;great&quot;.
`;

    const md = parseSubtitlesToMarkdown(vtt, {
      title: "Demo Talk",
      author: "FireTable",
      platform: "youtube",
    });

    expect(md).toContain("# Demo Talk");
    expect(md).toContain("> FireTable · youtube · en");
    expect(md).toContain("Hello world & friends.");
    expect(md).toContain("Welcome to Cinepull's test!");
    expect(md).toContain('Clean output works "great".');
    expect(md).not.toContain("WEBVTT");
    expect(md).not.toContain("STYLE");
    expect(md).not.toContain("NOTE");
    expect(md).not.toContain("<00:00");
    expect(md).not.toContain("{\\an8}");

    // Rolling line should appear only once
    const occurrences = md.match(/Welcome to Cinepull's test!/g) ?? [];
    expect(occurrences.length).toBe(1);
  });

  it("converts WebVTT cues to valid numbered SRT", () => {
    const vtt = `WEBVTT

00:01.200 --> 00:03.400
First line

00:04.000 --> 00:06.500 align:center
<c>Second line</c>
`;
    const srt = convertVttToSrt(vtt);
    expect(srt).toBe(
      "1\n00:00:01,200 --> 00:00:03,400\nFirst line\n\n2\n00:00:04,000 --> 00:00:06,500\nSecond line",
    );
  });

  it("strips short <MM:SS.mmm> tags, decodes hex entities, and preserves NOTES* cue identifiers", () => {
    const vtt = `WEBVTT
Language: en

NOTE
This multi-line NOTE block must be ignored.

NOTES-cue-id
00:02.000 --> 00:05.500
Start <00:04.200>middle &amp; &#x27;quoted&#x27; &#x2014; end!
`;

    const md = parseSubtitlesToMarkdown(vtt, {
      title: "Edge VTT",
      author: "Tester",
      platform: "direct",
    });

    expect(md).toContain("Start middle & 'quoted' — end!");
    expect(md).not.toContain("<00:04.200>");
    expect(md).not.toContain("&#x27;");
    expect(md).not.toContain("This multi-line NOTE block must be ignored.");
  });

  it("forwards ssrfOpts for direct VTT URLs without hitting external network", async () => {
    const res = await extractTranscript(
      { url: "https://cdn.example.com/captions/talk.vtt" },
      {
        ssrfOpts: {
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          fetch: async () =>
            new Response(
              "WEBVTT\n\n00:00.000 --> 00:02.000\nDirect VTT via ssrfOpts &#x27;works&#x27;.\n",
              { status: 200, headers: { "content-type": "text/vtt" } },
            ),
        },
      },
    );

    expect(res.markdown).toContain("Direct VTT via ssrfOpts 'works'.");
  });

  it("throws NoSubtitlesError when subtitle payload has no cues", () => {
    expect(() =>
      parseSubtitlesToMarkdown("WEBVTT\n\nNOTE empty file\n", { title: "Empty" }),
    ).toThrow(NoSubtitlesError);
  });

  it("extracts subtitles via yt-dlp into ephemeral temp dir and always cleans up in finally", async () => {
    const root = path.join(process.cwd(), ".data-tmp");
    await mkdir(root, { recursive: true });
    const baseTmp = await mkdtemp(path.join(root, "tx-unit-"));
    tempDirs.push(baseTmp);

    const mockSsrfOpts = {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async () => new Response("<html></html>", { status: 200 }),
    };

    const res = await extractTranscript(
      { url: "https://youtu.be/dQw4w9WgXcQ", format: "srt" },
      {
        dataTmpDir: baseTmp,
        ssrfOpts: mockSsrfOpts,
        runBinary: async (_bin, args) => {
          const pathsIdx = args.indexOf("--paths");
          const txDir = args[pathsIdx + 1];
          await writeFile(
            path.join(txDir, "subs.en.vtt"),
            "WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nNever gonna give you up.\n",
            "utf8",
          );
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      },
    );

    expect(res.markdown).toContain("Never gonna give you up.");
    expect(res.srt).toContain("00:00:00,500 --> 00:00:02,000");
    // Ephemeral tx_* directory must be cleaned up
    expect(await readdir(baseTmp)).toEqual([]);

    // No subtitles produced -> 404 NO_SUBTITLES + cleanup
    await expect(
      extractTranscript(
        { url: "https://youtu.be/dQw4w9WgXcQ" },
        {
          dataTmpDir: baseTmp,
          ssrfOpts: mockSsrfOpts,
          runBinary: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
        },
      ),
    ).rejects.toMatchObject({ code: "NO_SUBTITLES", status: 404 });
    expect(await readdir(baseTmp)).toEqual([]);
  });
});
