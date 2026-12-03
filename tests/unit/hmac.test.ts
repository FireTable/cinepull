import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HmacConfigError,
  matchesStrongIfRange,
  signDownloadToken,
  verifyDownloadToken,
  verifyDownloadTokenDetailed,
} from "@/lib/security/hmac";

const TEST_SECRET = "test_hmac_secret_00112233445566778899aabbccddeeff";

describe("HMAC download token signing & verification", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("signs and verifies a valid token with number ms and Date expiresAt", () => {
    const expMs = 2_000_000_000_000;
    const payload = { jobId: "job_12345678", expiresAt: expMs, nonce: "nonce_abc123" };
    const token = signDownloadToken(payload, { secret: TEST_SECRET });

    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(verifyDownloadToken(token, payload, { secret: TEST_SECRET, nowMs: expMs - 1000 })).toBe(
      true,
    );
    expect(
      verifyDownloadToken(
        token,
        { jobId: "job_12345678", expiresAt: new Date(expMs), nonce: "nonce_abc123" },
        { secret: TEST_SECRET, nowMs: expMs },
      ),
    ).toBe(true);
  });

  it("rejects expired tokens with EXPIRED reason", () => {
    const expMs = 2_000_000_000_000;
    const payload = { jobId: "job_12345678", expiresAt: expMs, nonce: "nonce_abc123" };
    const token = signDownloadToken(payload, { secret: TEST_SECRET });

    expect(
      verifyDownloadTokenDetailed(token, payload, { secret: TEST_SECRET, nowMs: expMs + 1 }),
    ).toEqual({ valid: false, reason: "EXPIRED" });
    expect(verifyDownloadToken(token, payload, { secret: TEST_SECRET, nowMs: expMs + 1 })).toBe(
      false,
    );
  });

  it("rejects 1-char tampered signature and length-mismatched signature safely", () => {
    const expMs = 2_000_000_000_000;
    const payload = { jobId: "job_12345678", expiresAt: expMs, nonce: "nonce_abc123" };
    const token = signDownloadToken(payload, { secret: TEST_SECRET });

    const flippedChar = token[0] === "A" ? "B" : "A";
    const tampered = `${flippedChar}${token.slice(1)}`;

    expect(
      verifyDownloadTokenDetailed(tampered, payload, { secret: TEST_SECRET, nowMs: expMs - 1000 }),
    ).toEqual({ valid: false, reason: "SIGNATURE_MISMATCH" });

    expect(
      verifyDownloadTokenDetailed(`${token}x`, payload, {
        secret: TEST_SECRET,
        nowMs: expMs - 1000,
      }),
    ).toEqual({ valid: false, reason: "SIGNATURE_MISMATCH" });
  });

  it("rejects tampered jobId, expiresAt, nonce, or wrong secret", () => {
    const expMs = 2_000_000_000_000;
    const payload = { jobId: "job_12345678", expiresAt: expMs, nonce: "nonce_abc123" };
    const token = signDownloadToken(payload, { secret: TEST_SECRET });

    expect(
      verifyDownloadTokenDetailed(
        token,
        { ...payload, jobId: "job_87654321" },
        { secret: TEST_SECRET, nowMs: expMs - 1000 },
      ),
    ).toEqual({ valid: false, reason: "SIGNATURE_MISMATCH" });

    expect(
      verifyDownloadTokenDetailed(
        token,
        { ...payload, expiresAt: expMs + 60_000 },
        { secret: TEST_SECRET, nowMs: expMs - 1000 },
      ),
    ).toEqual({ valid: false, reason: "SIGNATURE_MISMATCH" });

    expect(
      verifyDownloadTokenDetailed(
        token,
        { ...payload, nonce: "rotated_nonce1" },
        { secret: TEST_SECRET, nowMs: expMs - 1000 },
      ),
    ).toEqual({ valid: false, reason: "SIGNATURE_MISMATCH" });

    expect(
      verifyDownloadTokenDetailed(token, payload, {
        secret: "different_secret_value",
        nowMs: expMs - 1000,
      }),
    ).toEqual({ valid: false, reason: "SIGNATURE_MISMATCH" });
  });

  it("rejects malformed token strings and invalid payloads", () => {
    const expMs = 2_000_000_000_000;
    const payload = { jobId: "job_12345678", expiresAt: expMs, nonce: "nonce_abc123" };

    expect(verifyDownloadTokenDetailed("", payload, { secret: TEST_SECRET })).toEqual({
      valid: false,
      reason: "INVALID_FORMAT",
    });

    expect(verifyDownloadTokenDetailed("not!base64", payload, { secret: TEST_SECRET })).toEqual({
      valid: false,
      reason: "INVALID_FORMAT",
    });

    expect(
      verifyDownloadTokenDetailed(
        "abcd",
        { jobId: "../bad", expiresAt: expMs, nonce: "nonce_abc123" },
        { secret: TEST_SECRET },
      ),
    ).toEqual({ valid: false, reason: "INVALID_PAYLOAD" });
  });

  it("throws HmacConfigError when no secret is configured (zero hardcoded fallback)", () => {
    vi.stubEnv("DOWNLOAD_HMAC_SECRET", "");
    vi.stubEnv("BETTER_AUTH_SECRET", "");

    const payload = { jobId: "job_12345678", expiresAt: 2_000_000_000_000, nonce: "nonce_abc123" };
    expect(() => signDownloadToken(payload)).toThrow(HmacConfigError);
    expect(() => verifyDownloadToken("abcd", payload)).toThrow(HmacConfigError);
  });

  it("enforces RFC 9110 strong comparison in matchesStrongIfRange (rejects weak W/ ETags)", () => {
    const etag = '"cpj_12345678-abc123def456"';
    expect(matchesStrongIfRange(etag, etag)).toBe(true);
    expect(matchesStrongIfRange(`  ${etag}  `, etag)).toBe(true);
    expect(matchesStrongIfRange(`W/${etag}`, etag)).toBe(false);
    expect(matchesStrongIfRange(`w/${etag}`, etag)).toBe(false);
    expect(matchesStrongIfRange(null, etag)).toBe(false);
    expect(matchesStrongIfRange("", etag)).toBe(false);
    expect(matchesStrongIfRange('"cpj_12345678-other"', etag)).toBe(false);
    expect(matchesStrongIfRange("Wed, 21 Oct 2015 07:28:00 GMT", etag)).toBe(false);
  });
});
