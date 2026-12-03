import { Resend } from "resend";

import { getServerConfig } from "@/lib/env";

export interface SendVerificationEmailInput {
  to: string;
  url: string;
  subject?: string;
}

export type SendVerificationEmailResult =
  | { ok: true }
  | { ok: false; code: "EMAIL_QUOTA_EXCEEDED" | "INTERNAL"; message?: string };

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderVerificationEmailHtml(params: {
  to: string;
  verificationUrl: string;
}): string {
  const safeEmail = escapeHtml(params.to);
  const safeUrl = escapeHtml(params.verificationUrl);

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    "  <title>Verify your Cinepull email</title>",
    "</head>",
    '<body style="margin:0;padding:32px;background:#f7f4ef;color:#1d1b18;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;">',
    '  <div style="max-width:520px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e7e1d8;border-radius:12px;">',
    '    <h1 style="margin:0 0 12px;font-size:20px;font-weight:600;">Verify your Cinepull account</h1>',
    `    <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#4a453e;">Confirm <strong>${safeEmail}</strong> to unlock 8 daily downloads, 1080p quality, and API keys.</p>`,
    `    <p style="margin:0 0 24px;"><a href="${safeUrl}" style="display:inline-block;padding:10px 20px;background:#1d1b18;color:#ffffff;text-decoration:none;border-radius:8px;font-size:14px;font-weight:500;">Verify Email Address</a></p>`,
    '    <p style="margin:0;font-size:12px;line-height:1.5;color:#736c63;word-break:break-all;">Or open this link in your browser:<br>',
    `      <a href="${safeUrl}" style="color:#4a453e;">${safeUrl}</a>`,
    "    </p>",
    "  </div>",
    "</body>",
    "</html>",
  ].join("\n");
}

export async function sendVerificationEmail(
  input: SendVerificationEmailInput,
): Promise<SendVerificationEmailResult> {
  const cfg = getServerConfig();
  const subject = input.subject ?? "Verify your Cinepull email";
  const html = renderVerificationEmailHtml({
    to: input.to,
    verificationUrl: input.url,
  });

  if (process.env.NODE_ENV !== "production" && cfg.emailTestSinkUrl) {
    try {
      const response = await fetch(cfg.emailTestSinkUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: input.to,
          subject,
          verificationUrl: input.url,
          html,
        }),
      });
      if (!response.ok) {
        if (response.status === 429) {
          return { ok: false, code: "EMAIL_QUOTA_EXCEEDED", message: "Email quota exceeded" };
        }
        return {
          ok: false,
          code: "INTERNAL",
          message: `Test sink returned HTTP ${response.status}`,
        };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        code: "INTERNAL",
        message: err instanceof Error ? err.message : "Failed to post to EMAIL_TEST_SINK_URL",
      };
    }
  }

  if (cfg.resendApiKey) {
    try {
      const resend = new Resend(
        cfg.resendApiKey,
        cfg.resendApiBaseUrl ? { baseUrl: cfg.resendApiBaseUrl } : undefined,
      );
      const { error } = await resend.emails.send({
        from: cfg.resendFromEmail,
        to: input.to,
        subject,
        html,
      });
      if (error) {
        if (error.statusCode === 429) {
          return {
            ok: false,
            code: "EMAIL_QUOTA_EXCEEDED",
            message: error.message || "Email quota exceeded",
          };
        }
        return {
          ok: false,
          code: "INTERNAL",
          message: error.message || "Failed to send verification email",
        };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        code: "INTERNAL",
        message: err instanceof Error ? err.message : "Resend delivery failed",
      };
    }
  }

  if (process.env.NODE_ENV !== "production") {
    console.warn("[email] Verification email skipped (no RESEND_API_KEY or EMAIL_TEST_SINK_URL)");
    return { ok: true };
  }

  return {
    ok: false,
    code: "INTERNAL",
    message: "Email verification provider is not configured",
  };
}
