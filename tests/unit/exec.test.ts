import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { downloadWithFfmpeg } from "@/lib/engine/ffmpeg";
import { downloadWithYtdlp } from "@/lib/engine/ytdlp";
import * as execModule from "@/lib/security/exec";

import {
  SafeExecError,
  assertSafeCliUrl,
  assertSafeProxyUrl,
  assertValidFormatId,
  assertValidJobId,
  runSafeBinary,
  spawnSafeBinary,
  type ExecCallbackError,
  type ExecFileLike,
  type SpawnLike,
} from "@/lib/security/exec";

describe("exec argument validators", () => {
  it("validates safe formatId values and rejects option-injection / traversal strings", () => {
    expect(assertValidFormatId("bestvideo+bestaudio")).toBe("bestvideo+bestaudio");
    expect(assertValidFormatId("137.mp4_hd-1")).toBe("137.mp4_hd-1");

    for (const bad of [
      "",
      ".",
      "..",
      "a..b",
      ".foo",
      "foo.",
      "-f",
      "--exec=id",
      "a;rm -rf /",
      "../etc",
      "a".repeat(65),
      "137 140",
    ]) {
      expect(() => assertValidFormatId(bad)).toThrow(SafeExecError);
    }
  });

  it("validates safe jobId values and rejects short, long, leading-dash, or traversal IDs", () => {
    expect(assertValidJobId("job_12345678")).toBe("job_12345678");
    expect(assertValidJobId("cp-2026-abcdef01")).toBe("cp-2026-abcdef01");

    for (const bad of ["short", "-leadingdash", "../escape12", "bad/slash12", "x".repeat(65)]) {
      expect(() => assertValidJobId(bad)).toThrow(SafeExecError);
    }
  });

  it("validates CLI URLs", () => {
    expect(assertSafeCliUrl("https://youtu.be/dQw4w9WgXcQ")).toBe("https://youtu.be/dQw4w9WgXcQ");
    expect(() => assertSafeCliUrl("-https://youtu.be/abc")).toThrow(SafeExecError);
    expect(() => assertSafeCliUrl("file:///etc/passwd")).toThrow(SafeExecError);
    expect(() => assertSafeCliUrl("https://example.com/a\0b")).toThrow(SafeExecError);
    expect(() => assertSafeCliUrl("https://example.com/a b")).toThrow(SafeExecError);
    expect(() => assertSafeCliUrl("https://example.com\r\nX-Injected: 1")).toThrow(SafeExecError);
  });

  it("validates proxy URLs for http, https, and socks schemes while rejecting injections", () => {
    expect(assertSafeProxyUrl("http://proxy.local:8080")).toBe("http://proxy.local:8080/");
    expect(assertSafeProxyUrl("https://proxy.local:8443")).toBe("https://proxy.local:8443/");
    expect(assertSafeProxyUrl("socks4://127.0.0.1:1080")).toBe("socks4://127.0.0.1:1080");
    expect(assertSafeProxyUrl("socks4a://proxy.local:1080")).toBe("socks4a://proxy.local:1080");
    expect(assertSafeProxyUrl("socks5://user:pass@proxy.local:1080")).toBe(
      "socks5://user:pass@proxy.local:1080",
    );
    expect(assertSafeProxyUrl("socks5h://proxy.local:1080")).toBe("socks5h://proxy.local:1080");

    for (const bad of [
      "",
      "-evil",
      "http://proxy.local:8080\r\n",
      "http://proxy.local:8080\0",
      "http://proxy.local:8080/a b",
      "ftp://proxy.local:21",
      "file:///etc/passwd",
      "socks5:proxy.local:1080",
      "socks5://",
    ]) {
      expect(() => assertSafeProxyUrl(bad)).toThrow(SafeExecError);
    }
  });
});

describe("runSafeBinary", () => {
  it("rejects disallowed binaries", async () => {
    await expect(runSafeBinary("bash" as unknown as "ffprobe", ["-c", "id"])).rejects.toMatchObject(
      { code: "EXEC_INVALID_ARGS", status: 400 },
    );
  });

  it("invokes execFile with shell: false and array arguments", async () => {
    let capturedFile = "";
    let capturedArgs: readonly string[] = [];
    let capturedShell: unknown;

    const mockExec: ExecFileLike = (file, args, opts, cb) => {
      capturedFile = file;
      capturedArgs = args;
      capturedShell = opts.shell;
      cb(null, "ok\n", "");
    };

    const res = await runSafeBinary("yt-dlp", ["-J", "--no-playlist"], {
      targets: ["https://youtu.be/abc"],
      execFileImpl: mockExec,
    });

    expect(res).toEqual({ stdout: "ok\n", stderr: "", exitCode: 0 });
    expect(capturedFile).toBe("yt-dlp");
    expect(capturedShell).toBe(false);
    expect(capturedArgs).toEqual(["-J", "--no-playlist", "--", "https://youtu.be/abc"]);
  });

  it("rejects URLs passed without '--' on yt-dlp, aria2c, and ffprobe", async () => {
    const noopExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "", "");

    await expect(
      runSafeBinary("yt-dlp", ["-J", "https://youtu.be/abc"], { execFileImpl: noopExec }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary("aria2c", ["-x", "4", "https://cdn.example.com/v.mp4"], {
        execFileImpl: noopExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary("ffprobe", ["-v", "error", "https://cdn.example.com/v.mp4"], {
        execFileImpl: noopExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
  });

  it("rejects dash-prefixed targets or NUL bytes even with '--'", async () => {
    const noopExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "", "");

    await expect(
      runSafeBinary("yt-dlp", ["-J", "--", "--exec=id"], { execFileImpl: noopExec }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary("yt-dlp", ["-J"], {
        targets: ["-http://evil.com"],
        execFileImpl: noopExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary("yt-dlp", ["-J\0", "--", "https://youtu.be/abc"], { execFileImpl: noopExec }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
  });

  it("allows valid ffmpeg -i <httpUrl> and rejects dangerous file:/concat: schemes", async () => {
    const mockExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "done", "");

    const ok = await runSafeBinary(
      "ffmpeg",
      [
        "-nostdin",
        "-y",
        "-i",
        "https://cdn.example.com/playlist.m3u8",
        "-c",
        "copy",
        "/tmp/out.mp4",
      ],
      { execFileImpl: mockExec },
    );
    expect(ok.exitCode).toBe(0);

    await expect(
      runSafeBinary("ffmpeg", ["-nostdin", "-i", "file:///etc/passwd", "-f", "null", "-"], {
        execFileImpl: mockExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary("ffmpeg", ["-nostdin", "-i", "https://cdn.example.com/a.mp4"], {
        targets: ["/tmp/out.mp4"],
        execFileImpl: mockExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    // Bare POSIX path and `-f null -` output remain allowed
    const localOk = await runSafeBinary(
      "ffmpeg",
      ["-nostdin", "-i", "/tmp/foo/sample.wav", "-f", "null", "-"],
      { execFileImpl: mockExec },
    );
    expect(localOk.exitCode).toBe(0);
  });

  it("blocks nested, single-slash, and obscure libav protocols on ffmpeg and ffprobe", async () => {
    const noopExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "", "");

    const badProtocols = [
      "file:/tmp/a.wav",
      "subfile,,start,0,end,10,,:/tmp/a.wav",
      "subfile,,start,0,end,10,,:https://cdn.example.com/a.wav",
      "cache:/tmp/a.wav",
      "concat:/tmp/a.wav|/tmp/b.wav",
      "concatf:/tmp/list.txt",
      "crypto:/tmp/a.enc",
      "async:https://cdn.example.com/a.mp4",
      "pipe:0",
      "fd:3",
      "http:/example.com/a.mp4",
    ];

    for (const proto of badProtocols) {
      await expect(
        runSafeBinary("ffmpeg", ["-v", "error", "-i", proto, "-f", "null", "-"], {
          execFileImpl: noopExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      await expect(
        runSafeBinary("ffprobe", ["-v", "error", "-of", "json", "-show_format", "--", proto], {
          execFileImpl: noopExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Bare POSIX path and valid https:// URL after `--` still succeed on ffprobe
    await expect(
      runSafeBinary(
        "ffprobe",
        ["-v", "error", "-select_streams", "v:0", "-of", "json", "--", "/tmp/foo/sample.wav"],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    await expect(
      runSafeBinary(
        "ffprobe",
        ["-v", "error", "-of", "json", "--", "https://cdn.example.com/a.mp4"],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    // ffprobe without `--` on protocol input is also rejected
    await expect(
      runSafeBinary("ffprobe", ["-v", "error", "file:/tmp/a.wav"], { execFileImpl: noopExec }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
  });

  it("blocks disallowed ffmpeg output protocols and filter/side-file SSRF while allowing valid options", async () => {
    const noopExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "", "");

    const badOutputs = [
      "file:/tmp/out.wav",
      "file:///tmp/out.wav",
      "pipe:1",
      "fd:3",
      "tee:/tmp/out.wav",
      "subfile:/tmp/out.wav",
      "cache:/tmp/out.wav",
      "concat:/tmp/out.wav",
      "udp://127.0.0.1:9?pkt_size=188",
      "tcp://127.0.0.1:9000",
      "rtp://127.0.0.1:5004",
      "http://127.0.0.1:8080/exfil.wav",
      "https://evil.example/exfil.wav",
    ];

    for (const outTarget of badOutputs) {
      await expect(
        runSafeBinary("ffmpeg", ["-v", "error", "-y", "-i", "/tmp/in.wav", outTarget], {
          execFileImpl: noopExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      await expect(
        runSafeBinary("ffmpeg", ["-v", "error", "-i", "/tmp/in.wav", "--", outTarget], {
          execFileImpl: noopExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      // Unknown flags must NOT swallow dangerous output targets
      await expect(
        runSafeBinary("ffmpeg", ["-v", "error", "-i", "/tmp/in.wav", "-unknown_flag", outTarget], {
          execFileImpl: noopExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Guarded side-file / progress / muxer / filter-graph options
    await expect(
      runSafeBinary(
        "ffmpeg",
        ["-i", "/tmp/in.wav", "-progress", "http://127.0.0.1:8080/prog", "/tmp/out.wav"],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary(
        "ffmpeg",
        ["-i", "/tmp/in.wav", "-hls_segment_filename", "file:/tmp/seg_%03d.ts", "/tmp/out.m3u8"],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary(
        "ffmpeg",
        ["-i", "/tmp/in.wav", "-hls_key_info_file", "http://127.0.0.1:8080/key", "/tmp/out.m3u8"],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary(
        "ffmpeg",
        ["-i", "/tmp/in.wav", "-vf", "movie=file:/etc/passwd", "-f", "null", "-"],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary("ffmpeg", ["-i", "/tmp/in.wav", "-f", "tee", "/tmp/a.mp4|/tmp/b.mp4"], {
        execFileImpl: noopExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    // Legitimate colon-containing options (-ss, -aspect, -vf, -c:v, -b:a, -map, -metadata) + `-f null -` or POSIX path succeed
    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-nostdin",
          "-y",
          "-i",
          "/tmp/in.wav",
          "-ss",
          "00:00:00",
          "-to",
          "00:01:00",
          "-aspect",
          "16:9",
          "-vf",
          "scale=1280:720",
          "-f",
          "null",
          "-",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-nostdin",
          "-y",
          "-i",
          "/tmp/in.mp4",
          "-map",
          "0:v:0",
          "-map",
          "0:a:0",
          "-c:v",
          "libx264",
          "-c:a",
          "aac",
          "-b:a",
          "128k",
          "-metadata",
          "title=Cinepull",
          "/tmp/out.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  it("blocks filtergraph @instance, backslash-escaped protocols, and -f lavfi on ffmpeg and ffprobe", async () => {
    const noopExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "", "");

    const badFilterGraphs = [
      "movie@1=http\\\\:/\\\\/127.0.0.1\\\\:8080/a.mp4",
      "amovie@1='http\\:/\\/127.0.0.1\\:8080/a.wav'",
      "amovie@1='file\\:/tmp/a.wav'",
      "amovie@1='subfile,,start,0,,\\:/tmp/a.wav'",
      "amovie@1='subfile,,start,0,,:/tmp/a.wav'",
      "movie@custom=http://127.0.0.1:8080/a.mp4",
      "'movie@1'='cache:/tmp/a.mp4'",
    ];

    for (const fg of badFilterGraphs) {
      await expect(
        runSafeBinary("ffmpeg", ["-v", "error", "-filter_complex", fg, "-f", "null", "-"], {
          execFileImpl: noopExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-i", "/tmp/in.mp4", "-vf", fg, "-f", "null", "-"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Disallow -f lavfi in both ffmpeg and ffprobe
    for (const badLavfiInput of [
      "movie=http\\:/\\/127.0.0.1\\:8080/a.mp4",
      "movie='http\\:/\\/127.0.0.1\\:8080/a.mp4'",
      "movie=file\\:/tmp/a.wav",
      "movie=/tmp/a.mp4",
    ]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-f", "lavfi", "-i", badLavfiInput, "-f", "null", "-"],
          {
            execFileImpl: noopExec,
          },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      await expect(
        runSafeBinary(
          "ffprobe",
          ["-v", "error", "-f", "lavfi", "-i", badLavfiInput, "-show_format", "-of", "json"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Block backslash-escaped protocols and movie= filters even without -f lavfi
    await expect(
      runSafeBinary("ffmpeg", ["-v", "error", "-i", "file\\:/tmp/a.wav", "-f", "null", "-"], {
        execFileImpl: noopExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary(
        "ffprobe",
        ["-v", "error", "-show_format", "--", "movie@1=http\\:/\\/127.0.0.1\\:8080/a.mp4"],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    // Legitimate scale filtergraph with force_original_aspect_ratio=decrease passes cleanly
    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-nostdin",
          "-y",
          "-i",
          "/tmp/in.mp4",
          "-vf",
          "scale=w=1280:h=720:force_original_aspect_ratio=decrease",
          "/tmp/out.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  it("blocks all -filter stream specifiers, -/... file-backed options, and filter script flags", async () => {
    const noopExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "", "");

    const payload = "nullsink;movie@1=http\\\\:/\\\\/127.0.0.1\\\\:8080/a.mp4";
    for (const filterFlag of [
      "-filter:0",
      "-filter:1",
      "-filter:u",
      "-filter:v:u",
      "-filter:p:0",
      "-filter:i:0",
      "-filter:m:language:eng",
    ]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-i", "/tmp/in.mp4", filterFlag, payload, "-f", "null", "-"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-v",
          "error",
          "-i",
          "/tmp/in.mp4",
          "-filter:1",
          "anullsink;amovie@1=http\\\\:/\\\\/127.0.0.1\\\\:8080/a.wav",
          "-f",
          "null",
          "-",
        ],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    // Unknown -filter* variants cannot slip through
    for (const unknownFilterFlag of ["-filter:", "-filter_unknown", "-filter_complex:0"]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-i", "/tmp/in.mp4", unknownFilterFlag, "null", "-f", "null", "-"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Disallow -/... file-backed options on ffmpeg, ffprobe, yt-dlp, and aria2c
    await expect(
      runSafeBinary(
        "ffmpeg",
        ["-v", "error", "-i", "/tmp/in.mp4", "-/filter_complex", "/tmp/fg.txt", "-f", "null", "-"],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary(
        "ffmpeg",
        ["-v", "error", "-i", "/tmp/in.mp4", "-/vf", "/tmp/fg.txt", "-f", "null", "-"],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary(
        "ffprobe",
        ["-v", "error", "-/f", "/tmp/f.txt", "-/i", "/tmp/i.txt", "-show_format", "-of", "json"],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary("ffprobe", ["-v", "error", "-/i", "/tmp/i.txt", "-show_format"], {
        execFileImpl: noopExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary("yt-dlp", ["-/config-location", "--", "https://youtu.be/abc"], {
        execFileImpl: noopExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    // Disallow -filter_complex_script and -filter_script*
    for (const scriptFlag of [
      "-filter_complex_script",
      "-filter_script",
      "-filter_script:v",
      "-filter_script:0",
    ]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-i", "/tmp/in.mp4", scriptFlag, "/tmp/fg.txt", "-f", "null", "-"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Sibling stream-specifier flags enforce validation and allow legitimate M2 pipelines
    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-v",
          "error",
          "-i",
          "/tmp/in.mp4",
          "-dump_attachment:0",
          "http://127.0.0.1:8080/att",
          "-f",
          "null",
          "-",
        ],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-nostdin",
          "-y",
          "-i",
          "/tmp/in.mp4",
          "-c:0",
          "libx264",
          "-b:0",
          "1500k",
          "-aspect:0",
          "16:9",
          "-filter:0",
          "scale=1280:720",
          "-metadata:s:0",
          "language=eng",
          "-vframes",
          "1",
          "-aframes",
          "1",
          "/tmp/out.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    // Legitimate HLS packaging also succeeds
    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-nostdin",
          "-y",
          "-i",
          "/tmp/in.mp4",
          "-c:v",
          "copy",
          "-c:a",
          "copy",
          "-f",
          "hls",
          "-hls_time",
          "2",
          "-hls_list_size",
          "0",
          "-hls_segment_filename",
          "/tmp/seg_%03d.ts",
          "/tmp/index.m3u8",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  it("blocks -vf/-af/-lavfi OPT_SPEC filtergraphs, -f:<spec> lavfi/tee, tee protocol smuggling, and unvalidated :<spec> flags", async () => {
    const noopExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "", "");

    const videoPayload = "nullsink;movie=http\\\\:/\\\\/127.0.0.1\\\\:8080/sample.mp4";
    const audioPayload = "anullsink;amovie=http\\\\:/\\\\/127.0.0.1\\\\:8080/sample.wav";

    for (const flag of ["-vf:0", "-vf:v", "-vf:u", "-vf:", "-lavfi:0", "-lavfi:"]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-i", "/tmp/in.mp4", flag, videoPayload, "-f", "null", "-"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    for (const flag of ["-af:0", "-af:a", "-af:"]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-i", "/tmp/in.mp4", flag, audioPayload, "-f", "null", "-"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Empty-colon filtergraph flags are rejected even with benign filter values
    for (const emptyColonFlag of ["-vf:", "-af:", "-lavfi:", "-filter:", "-filter_complex:"]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-i", "/tmp/in.mp4", emptyColonFlag, "null", "-f", "null", "-"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // -f:<spec> and -f: lavfi / tee bans on both ffmpeg and ffprobe
    for (const fFlag of ["-f:0", "-f:"]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", fFlag, "lavfi", "-i", "color=c=black:s=16x16:d=0.1", "-f", "null", "-"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      await expect(
        runSafeBinary(
          "ffprobe",
          ["-v", "error", fFlag, "lavfi", "-i", "color=c=black:s=16x16:d=0.1", "-show_format"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-i", "/tmp/in.mp4", fFlag, "tee", "/tmp/out.mp4"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Output target protocol smuggling via [f=mpegts]... and backslash-escaped delimiters
    for (const smuggledOut of [
      "[f=mpegts]http\\:/\\/127.0.0.1:8080/tee.ts",
      "[f=mpegts]http\\\\:/\\\\/127.0.0.1:8080/tee.ts",
      "[f=mpegts]file:/tmp/out.ts",
      "/tmp/a.mp4|[f=mpegts]http://127.0.0.1:8080/tee.ts",
    ]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          ["-v", "error", "-i", "/tmp/in.mp4", "-c:v", "copy", "-map", "0:v", smuggledOut],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Unvalidated :<spec> fall-throughs and local-path flags are rejected
    for (const badArgs of [
      ["-v", "error", "-i:0", "/tmp/in.mp4", "-f", "null", "-"],
      [
        "-v",
        "error",
        "-i",
        "/tmp/in.mp4",
        "-progress:0",
        "http://127.0.0.1:8080/p",
        "-f",
        "null",
        "-",
      ],
      ["-v", "error", "-i", "/tmp/in.mp4", "-aspect:", "16:9", "-f", "null", "-"],
      ["-v", "error", "-i", "/tmp/in.mp4", "-c:", "copy", "-f", "null", "-"],
      ["-v", "error", "-i", "/tmp/in.mp4", "-metadata:", "a=b", "-f", "null", "-"],
      [
        "-v",
        "error",
        "-i",
        "/tmp/in.mp4",
        "-print_graphs_file",
        "file:/tmp/g.txt",
        "-f",
        "null",
        "-",
      ],
      ["-v", "error", "-i", "/tmp/in.mp4", "-attach", "http://127.0.0.1:8080/a", "-f", "null", "-"],
    ]) {
      await expect(
        runSafeBinary("ffmpeg", badArgs, { execFileImpl: noopExec }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    await expect(
      runSafeBinary("ffprobe", ["-v", "error", "-i:0", "/tmp/in.mp4", "-show_format"], {
        execFileImpl: noopExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
  });

  it("validates --referer and --proxy values instead of exempting them", async () => {
    const captured: string[][] = [];
    const mockExec: ExecFileLike = (_f, args, _o, cb) => {
      captured.push([...args]);
      cb(null, "ok", "");
    };

    // Valid --proxy + -- + URL succeeds
    await expect(
      runSafeBinary(
        "yt-dlp",
        ["--proxy", "http://proxy.local:8080", "--", "https://youtu.be/abc"],
        { execFileImpl: mockExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(captured[0]).toEqual([
      "--proxy",
      "http://proxy.local:8080",
      "--",
      "https://youtu.be/abc",
    ]);

    // Valid --referer + -- + URL succeeds
    await expect(
      runSafeBinary(
        "yt-dlp",
        ["--referer", "https://example.com/page", "--", "https://youtu.be/abc"],
        { execFileImpl: mockExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    // --referer CRLF injection, leading dash, and non-http scheme rejected
    for (const badReferer of [
      "https://example.com\r\nX-Injected: 1",
      "-evil",
      "file:///etc/passwd",
    ]) {
      await expect(
        runSafeBinary("yt-dlp", ["--referer", badReferer, "--", "https://youtu.be/abc"], {
          execFileImpl: mockExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      await expect(
        runSafeBinary("yt-dlp", [`--referer=${badReferer}`, "--", "https://youtu.be/abc"], {
          execFileImpl: mockExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // --proxy leading dash, CRLF injection, and invalid scheme rejected
    for (const badProxy of ["-evil", "http://proxy.local:8080\r\n", "ftp://proxy.local:21"]) {
      await expect(
        runSafeBinary("yt-dlp", ["--proxy", badProxy, "--", "https://youtu.be/abc"], {
          execFileImpl: mockExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      await expect(
        runSafeBinary("yt-dlp", [`--proxy=${badProxy}`, "--", "https://youtu.be/abc"], {
          execFileImpl: mockExec,
        }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Valid --proxy still requires '--' before positional media URL
    await expect(
      runSafeBinary("yt-dlp", ["--proxy", "http://proxy.local:8080", "https://youtu.be/abc"], {
        execFileImpl: mockExec,
      }),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
  });

  it("enforces strict exact-allowlists and blocks unrecognized-flag arity desync across all 5 binaries", async () => {
    const noopExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "", "");

    // ffmpeg: Iteration 6 unrecognized-flag arity desync SSRF vectors
    for (const badFfmpegArgs of [
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-f",
        "mpegts",
        "-dump_separator",
        "-metadata",
        "http://127.0.0.1:8080/desync.ts",
      ],
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-brand",
        "-referer",
        "http://127.0.0.1:8080/desync.mp4",
      ],
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-creation_program",
        "-hls_base_url",
        "http://127.0.0.1:8080/desync.ts",
      ],
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-format_whitelist",
        "-referer",
        "http://127.0.0.1:8080/desync.ts",
      ],
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-dump_separator",
        "-headers",
        "http://127.0.0.1:8080/desync.ts",
      ],
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-f",
        "mpegts",
        "-dump_separator",
        "-metadata",
        "tls://127.0.0.1:9000",
      ],
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-f",
        "rawvideo",
        "-dump_separator",
        "-metadata",
        "md5:/tmp/out.md5",
      ],
      ["-v", "error", "-y", "-i", "/tmp/in.mp4", "-some_unknown_flag", "-f", "null", "-"],
      // Removed https?:// exemption on -metadata, -headers, -user_agent
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-metadata",
        "title=https://evil.com",
        "/tmp/out.mp4",
      ],
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-metadata:s:0",
        "comment=http://127.0.0.1:8080/exfil",
        "/tmp/out.mp4",
      ],
      ["-v", "error", "-y", "-i", "/tmp/in.mp4", "-metadata", "md5:/tmp/x", "/tmp/out.mp4"],
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-headers",
        "http://127.0.0.1:8080/exfil",
        "/tmp/out.mp4",
      ],
      [
        "-v",
        "error",
        "-y",
        "-i",
        "/tmp/in.mp4",
        "-user_agent",
        "https://evil.example/ua\r\nX-Test: 1",
        "/tmp/out.mp4",
      ],
      // 1-arg flag consuming another -flag as value
      ["-v", "-metadata", "title=foo", "-i", "/tmp/in.mp4", "-f", "null", "-"],
      // -map_metadata is 1-arg, not 0-arg
      ["-v", "error", "-i", "/tmp/in.mp4", "-map_metadata"],
      // -i with movie= without -f lavfi
      ["-v", "error", "-i", "movie=/tmp/a.mp4", "-f", "null", "-"],
    ]) {
      await expect(
        runSafeBinary("ffmpeg", badFfmpegArgs, { execFileImpl: noopExec }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // ffprobe: Iteration 6 desync vectors, --referer/--proxy ban, unknown flags, and positional before --
    for (const badFfprobeArgs of [
      [
        "-v",
        "error",
        "-print_filename",
        "--referer",
        "http://127.0.0.1:8080/sample.mp4",
        "-show_format",
        "-of",
        "json",
      ],
      [
        "-v",
        "error",
        "-user_agent",
        "--referer",
        "http://127.0.0.1:8080/sample.mp4",
        "-show_format",
        "-of",
        "json",
      ],
      [
        "-v",
        "error",
        "-user_agent",
        "--proxy",
        "http://127.0.0.1:8080/sample.mp4",
        "-show_format",
        "-of",
        "json",
      ],
      [
        "-v",
        "error",
        "-dump_separator",
        "--referer",
        "http://127.0.0.1:8080/sample.mp4",
        "-show_format",
        "-of",
        "json",
      ],
      ["-v", "error", "--referer", "https://example.com", "--", "/tmp/in.mp4"],
      ["-v", "error", "--proxy", "http://127.0.0.1:8080", "--", "/tmp/in.mp4"],
      ["-v", "error", "-show_entries", "http://127.0.0.1:8080/x", "--", "/tmp/in.mp4"],
      ["-v", "error", "-show_entries", "file:/etc/passwd", "--", "/tmp/in.mp4"],
      ["-v", "error", "/tmp/in.mp4"],
    ]) {
      await expect(
        runSafeBinary("ffprobe", badFfprobeArgs, { execFileImpl: noopExec }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Valid ffprobe -show_entries and -select_streams succeed
    await expect(
      runSafeBinary(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_format",
          "-show_streams",
          "-show_entries",
          "format=duration,size:stream=codec_type,width,height",
          "-select_streams",
          "v:0",
          "-of",
          "json",
          "--",
          "/tmp/in.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    // yt-dlp: Iteration 6 desync vectors, unknown flags, traversal in output/paths, bad = forms
    for (const badYtdlpArgs of [
      ["--user-agent", "--referer", "http://127.0.0.1:8080/ssrf"],
      ["--user-agent", "--proxy", "http://127.0.0.1:8080/ssrf"],
      ["--unknown-ytdlp-flag", "--", "https://youtu.be/abc"],
      ["--dump-json=1", "--", "https://youtu.be/abc"],
      ["-f=best", "--", "https://youtu.be/abc"],
      ["-o", "../escape.mp4", "--", "https://youtu.be/abc"],
      ["--paths", "/tmp/../escape", "--", "https://youtu.be/abc"],
      ["--", "/tmp/local-file.mp4"],
    ]) {
      await expect(
        runSafeBinary("yt-dlp", badYtdlpArgs, { execFileImpl: noopExec }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Valid yt-dlp pipeline succeeds
    await expect(
      runSafeBinary(
        "yt-dlp",
        [
          "--no-playlist",
          "--no-warnings",
          "--newline",
          "--proxy=http://proxy.local:8080",
          "--referer=https://example.com/watch",
          "-f",
          "bestvideo+bestaudio/best",
          "-o",
          "/data/tmp/job_12345678/%(id)s.%(ext)s",
          "--js-runtimes",
          "deno",
          "--",
          "https://youtu.be/dQw4w9WgXcQ",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    // aria2c: Iteration 6 desync vectors, unknown flags, traversal, bad bool = values
    for (const badAriaArgs of [
      ["-U", "--referer", "http://127.0.0.1:8080/ssrf"],
      ["-U", "--proxy", "http://127.0.0.1:8080/ssrf"],
      ["--unknown-aria-flag", "--", "https://cdn.example.com/v.mp4"],
      ["--continue=maybe", "--", "https://cdn.example.com/v.mp4"],
      ["--dir", "../escape", "--", "https://cdn.example.com/v.mp4"],
      ["--out", "../escape.mp4", "--", "https://cdn.example.com/v.mp4"],
      ["-x=4", "--", "https://cdn.example.com/v.mp4"],
      ["--", "/tmp/local.mp4"],
    ]) {
      await expect(
        runSafeBinary("aria2c", badAriaArgs, { execFileImpl: noopExec }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // Valid aria2c pipeline succeeds
    await expect(
      runSafeBinary(
        "aria2c",
        [
          "--continue=true",
          "--allow-overwrite=true",
          "--check-certificate=false",
          "--console-log-level=warn",
          "--summary-interval=0",
          "--show-console-readout=false",
          "-x",
          "4",
          "-s",
          "4",
          "-k",
          "1M",
          "--dir",
          "/data/tmp/job_12345678",
          "--out",
          "video.mp4",
          "--http-proxy=http://proxy.local:8080",
          "--referer=https://example.com",
          "--",
          "https://cdn.example.com/video.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    // deno: strictly --version and -V only
    await expect(runSafeBinary("deno", ["-V"], { execFileImpl: noopExec })).resolves.toMatchObject({
      exitCode: 0,
    });

    for (const badDenoArgs of [
      ["eval", "console.log(1)"],
      ["--allow-all", "--version"],
      ["run", "script.ts"],
      ["--", "--version"],
    ]) {
      await expect(
        runSafeBinary("deno", badDenoArgs, { execFileImpl: noopExec }),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }
  });

  it("maps ENOENT, timeout, maxBuffer, and non-zero exit codes to SafeExecError", async () => {
    const enoentExec: ExecFileLike = (_f, _a, _o, cb) => {
      const err: ExecCallbackError = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      cb(err, "", "");
    };
    await expect(
      runSafeBinary("deno", ["--version"], { execFileImpl: enoentExec }),
    ).rejects.toMatchObject({ code: "BINARY_NOT_FOUND", status: 503 });

    const timeoutExec: ExecFileLike = (_f, _a, _o, cb) => {
      const err: ExecCallbackError = Object.assign(new Error("timed out"), {
        killed: true,
        code: "ETIMEDOUT",
      });
      cb(err, "", "timeout stderr");
    };
    await expect(
      runSafeBinary("yt-dlp", ["--version"], { execFileImpl: timeoutExec }),
    ).rejects.toMatchObject({ code: "EXEC_TIMEOUT", status: 504 });

    const maxBufExec: ExecFileLike = (_f, _a, _o, cb) => {
      const err: ExecCallbackError = Object.assign(new Error("maxBuffer exceeded"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      });
      cb(err, "", "");
    };
    await expect(
      runSafeBinary("ffprobe", ["-version"], { execFileImpl: maxBufExec }),
    ).rejects.toMatchObject({ code: "EXEC_OUTPUT_TOO_LARGE", status: 502 });

    const failExec: ExecFileLike = (_f, _a, _o, cb) => {
      const err: ExecCallbackError = Object.assign(new Error("exit 1"), { code: 1 });
      cb(err, "", "invalid input");
    };
    await expect(
      runSafeBinary("ffprobe", ["-version"], { execFileImpl: failExec }),
    ).rejects.toMatchObject({ code: "EXEC_FAILED", status: 502, exitCode: 1 });
  });

  it("executes real ffprobe -version on the host", async () => {
    const res = await runSafeBinary("ffprobe", ["-version"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/ffprobe version/i);
  });

  it("validates ffmpeg -protocol_whitelist, -allowed_extensions, and yt-dlp bgutil --extractor-args", async () => {
    const noopExec: ExecFileLike = (_f, _a, _o, cb) => cb(null, "", "");

    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-nostdin",
          "-y",
          "-protocol_whitelist",
          "file,http,https,tcp,tls,crypto",
          "-allowed_extensions",
          "mp4,m4s,ts,m3u8",
          "-allowed_segment_extensions",
          "ts,m4s,key",
          "-i",
          "https://cdn.example.com/master.m3u8",
          "-c",
          "copy",
          "/tmp/out.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-nostdin",
          "-y",
          "-protocol_whitelist",
          "file,http,https,tcp,tls,crypto,httpproxy",
          "-http_proxy",
          "http://127.0.0.1:8080",
          "-i",
          "https://cdn.example.com/master.m3u8",
          "-c",
          "copy",
          "/tmp/out.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-nostdin",
          "-protocol_whitelist",
          "file,http,https,tcp,tls,crypto,httpproxy",
          "-i",
          "httpproxy://127.0.0.1:8080/a.mp4",
          "/tmp/out.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    for (const badWhitelist of ["pipe,http", "file,concat", "-http", "subfile,https", ""]) {
      await expect(
        runSafeBinary(
          "ffmpeg",
          [
            "-nostdin",
            "-protocol_whitelist",
            badWhitelist,
            "-i",
            "https://cdn.example.com/a.m3u8",
            "/tmp/out.mp4",
          ],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    await expect(
      runSafeBinary(
        "ffmpeg",
        [
          "-nostdin",
          "-allowed_extensions",
          "ALL",
          "-i",
          "https://cdn.example.com/a.m3u8",
          "/tmp/out.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    await expect(
      runSafeBinary(
        "yt-dlp",
        [
          "--dump-single-json",
          "--extractor-args",
          "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416",
          "--",
          "https://youtu.be/dQw4w9WgXcQ",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    await expect(
      runSafeBinary(
        "yt-dlp",
        [
          "--dump-single-json",
          "--extractor-args",
          "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416",
          "--extractor-args",
          "youtube:player_client=default,mweb,web_embedded",
          "--",
          "https://youtu.be/dQw4w9WgXcQ",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    await expect(
      runSafeBinary(
        "yt-dlp",
        [
          "--dump-single-json",
          "--extractor-args",
          "youtubepot-bgutilhttp:base_url=file:///etc/passwd",
          "--",
          "https://youtu.be/dQw4w9WgXcQ",
        ],
        { execFileImpl: noopExec },
      ),
    ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

    // Block ';' suffix injection in yt-dlp --extractor-args base_url (both space and '=' forms)
    for (const injectedArg of [
      "youtubepot-bgutilhttp:base_url=http://example.com;other=1",
      "youtubepot-bgutilhttp:base_url=http://example.com/path;youtube:player_client=web",
    ]) {
      await expect(
        runSafeBinary(
          "yt-dlp",
          ["--dump-single-json", "--extractor-args", injectedArg, "--", "https://youtu.be/abc"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });

      await expect(
        runSafeBinary(
          "yt-dlp",
          ["--dump-single-json", `--extractor-args=${injectedArg}`, "--", "https://youtu.be/abc"],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }

    // ffprobe accepts valid -http_proxy and rejects invalid proxy URLs
    await expect(
      runSafeBinary(
        "ffprobe",
        [
          "-v",
          "error",
          "-http_proxy",
          "http://127.0.0.1:8080",
          "-show_format",
          "--",
          "https://cdn.example.com/a.mp4",
        ],
        { execFileImpl: noopExec },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });

    for (const badProxy of ["-evil", "file:///etc/passwd", "http://127.0.0.1:8080\r\n"]) {
      await expect(
        runSafeBinary(
          "ffprobe",
          [
            "-v",
            "error",
            "-http_proxy",
            badProxy,
            "-show_format",
            "--",
            "https://cdn.example.com/a.mp4",
          ],
          { execFileImpl: noopExec },
        ),
      ).rejects.toMatchObject({ code: "EXEC_INVALID_ARGS" });
    }
  });
});

describe("spawnSafeBinary", () => {
  it("streams stdout/stderr lines split on \\r and \\n with shell: false and '--' targets", async () => {
    let capturedArgs: readonly string[] = [];
    let capturedShell: unknown;
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const mockSpawn: SpawnLike = (_file, args, opts) => {
      capturedArgs = args;
      capturedShell = opts.shell;
      const emitter = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: (sig?: NodeJS.Signals | number) => boolean;
      };
      emitter.stdout = new PassThrough();
      emitter.stderr = new PassThrough();
      emitter.kill = () => true;

      queueMicrotask(() => {
        emitter.stdout.write("[download]  10% at 1MB/s\r[download]  50% at 2MB/s\n");
        emitter.stderr.write("warn line 1\npartial tail");
        emitter.stdout.end();
        emitter.stderr.end();
        emitter.emit("close", 0, null);
      });
      return emitter;
    };

    const res = await spawnSafeBinary("yt-dlp", ["--newline"], {
      targets: ["https://youtu.be/abc"],
      onStdoutLine: (line) => stdoutLines.push(line),
      onStderrLine: (line) => stderrLines.push(line),
      spawnImpl: mockSpawn,
    });

    expect(res.exitCode).toBe(0);
    expect(capturedShell).toBe(false);
    expect(capturedArgs).toEqual(["--newline", "--", "https://youtu.be/abc"]);
    expect(stdoutLines).toEqual(["[download]  10% at 1MB/s", "[download]  50% at 2MB/s"]);
    expect(stderrLines).toEqual(["warn line 1", "partial tail"]);
  });

  it("terminates child with SIGTERM on AbortSignal and rejects with EXEC_ABORTED", async () => {
    const controller = new AbortController();
    const signalsSent: Array<NodeJS.Signals | number | undefined> = [];

    const mockSpawn: SpawnLike = () => {
      const emitter = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: (sig?: NodeJS.Signals | number) => boolean;
      };
      emitter.stdout = new PassThrough();
      emitter.stderr = new PassThrough();
      emitter.kill = (sig) => {
        signalsSent.push(sig);
        emitter.stdout.end();
        emitter.stderr.end();
        emitter.emit("close", null, "SIGTERM");
        return true;
      };
      queueMicrotask(() => controller.abort());
      return emitter;
    };

    await expect(
      spawnSafeBinary("ffmpeg", ["-nostdin", "-version"], {
        signal: controller.signal,
        spawnImpl: mockSpawn,
      }),
    ).rejects.toMatchObject({ code: "EXEC_ABORTED", status: 499 });
    expect(signalsSent).toEqual(["SIGTERM"]);
  });

  it("rejects pre-aborted signals without spawning and maps ENOENT to BINARY_NOT_FOUND", async () => {
    const controller = new AbortController();
    controller.abort();
    let spawned = false;

    await expect(
      spawnSafeBinary("ffprobe", ["-version"], {
        signal: controller.signal,
        spawnImpl: () => {
          spawned = true;
          throw new Error("should not spawn");
        },
      }),
    ).rejects.toMatchObject({ code: "EXEC_ABORTED" });
    expect(spawned).toBe(false);

    const enoentSpawn: SpawnLike = () => {
      const emitter = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      emitter.stdout = new PassThrough();
      emitter.stderr = new PassThrough();
      emitter.kill = () => true;
      queueMicrotask(() => {
        const err = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
        emitter.emit("error", err);
      });
      return emitter;
    };

    await expect(
      spawnSafeBinary("deno", ["--version"], { spawnImpl: enoentSpawn }),
    ).rejects.toMatchObject({ code: "BINARY_NOT_FOUND", status: 503 });
  });

  it("omits file protocol from remote non-snapshot ffmpeg -protocol_whitelist and forwards validated formatId via --format in downloadWithYtdlp", async () => {
    const root = path.join(process.cwd(), ".data-tmp");
    await mkdir(root, { recursive: true });
    const tmpDir = await mkdtemp(path.join(root, "exec-tier5-"));
    const outPath = path.join(tmpDir, "out.mp4");

    const capturedArgs: { bin: string; args: string[] }[] = [];
    const spawnSpy = vi
      .spyOn(execModule, "spawnSafeBinary")
      .mockImplementation(async (bin, args) => {
        capturedArgs.push({ bin, args: [...args] });
        if (bin === "ffmpeg") {
          await writeFile(outPath, Buffer.alloc(128, 1));
        } else if (bin === "yt-dlp") {
          await writeFile(path.join(tmpDir, "artifact.mp4"), Buffer.alloc(128, 2));
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });
    const runSpy = vi.spyOn(execModule, "runSafeBinary").mockImplementation(async (bin) => {
      if (bin === "ffprobe") {
        return {
          stdout: JSON.stringify({
            streams: [{ codec_type: "video", codec_name: "h264", height: 720 }],
            format: { duration: "2.0" },
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    try {
      await downloadWithFfmpeg({
        input: "https://cdn.example.com/direct.mp4",
        platform: "direct",
        mode: "video",
        quality: "720p_mp4",
        outputPath: outPath,
        isHls: false,
        isRemote: true,
        bypassExtractorProxy: true,
      });
      const ffCall = capturedArgs.find((c) => c.bin === "ffmpeg");
      expect(ffCall).toBeDefined();
      const wlIdx = ffCall!.args.indexOf("-protocol_whitelist");
      expect(wlIdx).toBeGreaterThanOrEqual(0);
      const wlTokens = ffCall!.args[wlIdx + 1].split(",");
      expect(wlTokens).not.toContain("file");
      expect(wlTokens).toContain("http");
      expect(wlTokens).toContain("https");

      await downloadWithYtdlp({
        canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        platform: "youtube",
        mode: "video",
        quality: "720p_mp4",
        formatId: "137+140",
        jobDir: tmpDir,
        bypassExtractorProxy: true,
      });
      const ytdlpCall = capturedArgs.find((c) => c.bin === "yt-dlp");
      expect(ytdlpCall).toBeDefined();
      const fmtIdx = ytdlpCall!.args.indexOf("--format");
      expect(fmtIdx).toBeGreaterThanOrEqual(0);
      expect(ytdlpCall!.args[fmtIdx + 1]).toBe("137+140");
    } finally {
      spawnSpy.mockRestore();
      runSpy.mockRestore();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
