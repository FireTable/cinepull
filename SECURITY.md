# Security Policy

## Supported Versions

Cinepull is released from the `main` branch. Security fixes land on `main` and in the next published container image (`ghcr.io/firetable/cinepull:latest`). Older tags are not patched.

## Reporting a Vulnerability

**Please do not open public GitHub issues, discussions, or pull requests for security problems.**

Report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability):
open the repository's **Security** tab and choose **Report a vulnerability**.

Please include:

- A description of the issue and its impact (e.g. SSRF bypass, command injection, auth/credit bypass, secret exposure).
- Steps to reproduce or a proof of concept, and the affected commit or image tag.
- Your configuration (`PUBLIC_MODE`, `DELIVERY_MODE`, reverse proxy) if relevant. Never include real credentials.

## What to Expect

- Acknowledgement within **3 business days**.
- An initial assessment and severity within **7 days**.
- A fix or mitigation plan, coordinated disclosure timing agreed with you, and credit in the advisory if you want it.

## Scope

In scope: the Cinepull application code in this repository (route handlers, SSRF guard, subprocess wrappers, signed download links, auth/credits, MCP server) and the published Docker image.

Out of scope: vulnerabilities in third-party extractors (`yt-dlp`, `ffmpeg`, `aria2c`) that are not caused by how Cinepull invokes them, denial of service via sheer request volume, and findings against deployments you do not own.

See [docs/SECURITY.md](docs/SECURITY.md) for the security model and hardening guidance.
