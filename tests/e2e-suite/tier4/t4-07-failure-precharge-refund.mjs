import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  createCompletedJobViaApi,
  isJobCreatedStatus,
  makeScratchDir,
  withModeServer,
} from "./_helpers.mjs";

export const tests = [
  {
    id: "T4-07",
    feature: "T4",
    tags: ["F7", "F11"],
    title: "Atomic credit pre-charge, upstream 502 failure refund & retry recovery",
    async run(ctx) {
      await withModeServer(ctx, true, async (pubCtx) => {
        const user = await pubCtx.helpers.provisionVerifiedUser({ bonusCredits: 4 });
        const initialBal = await pubCtx.db.getUserCreditBalance(user.userId);
        assert.equal(
          initialBal.balance,
          12,
          `Expected initial balance 12 (dailyLimit 8 + bonusCredits 4), got ${initialBal.balance}`,
        );

        const scratchDir = makeScratchDir(pubCtx);
        const tmp1080 = path.join(scratchDir, `t4-07-1080p-${Date.now()}.mp4`);
        const mediaUrl = `${pubCtx.fixture.baseUrl}/media/sample-1080p.mp4?t4_refund=${Date.now()}`;
        let retryJob = null;

        try {
          const probeRes = await user.client.post("/api/probe", { url: mediaUrl });
          assert.equal(probeRes.status, 200, `Probe failed: ${probeRes.text}`);
          const opt1080 =
            probeRes.data?.options?.video?.find((o) =>
              String(o.id || o.quality || o.name || "")
                .toLowerCase()
                .includes("1080"),
            ) || probeRes.data?.options?.video?.[0];
          const formatId = opt1080?.id || opt1080?.formatId || "1080p_mp4";

          // Force upstream 502 after probe so download fails mid-pull
          pubCtx.fixture.setMediaRouteBehavior("/media/sample-1080p.mp4", { statusCode: 502 });

          const failJobRes = await user.client.post("/api/jobs", {
            url: mediaUrl,
            mode: "video",
            quality: "1080p",
            formatId,
          });
          assert.ok(isJobCreatedStatus(failJobRes.status), `Create job failed: ${failJobRes.text}`);
          const failedJobId = failJobRes.data.jobId;

          const sse = await user.client.streamSse(
            failJobRes.data.eventsUrl || `/api/jobs/${failedJobId}/events`,
            {
              timeoutMs: 25_000,
              stopOnEventTypes: ["failed", "completed"],
            },
          );
          const failedEv = sse.events.find((e) => e.event === "failed");
          assert.ok(failedEv, `Expected SSE failed event, got ${JSON.stringify(sse.events)}`);
          assert.equal(
            failedEv.data?.refunded,
            true,
            `Expected refunded: true in SSE failed event, got ${JSON.stringify(failedEv.data)}`,
          );

          const jobLedger = await pubCtx.db.getCreditLedger({ jobId: failedJobId });
          const prechargeRows = jobLedger.filter((r) => r.reason === "download_precharge");
          const refundRows = jobLedger.filter((r) => r.reason === "download_refund");
          assert.equal(prechargeRows.length, 1, "Expected 1 download_precharge row");
          assert.equal(Number(prechargeRows[0].delta), -2, "1080p precharge must be -2");
          assert.equal(
            Number(prechargeRows[0].balance_after),
            initialBal.balance - 2,
            `Precharge balance_after must be ${initialBal.balance - 2}, got ${prechargeRows[0].balance_after}`,
          );
          assert.equal(refundRows.length, 1, "Expected 1 download_refund row");
          assert.equal(Number(refundRows[0].delta), 2, "1080p refund must be +2");
          assert.equal(
            Number(refundRows[0].balance_after),
            initialBal.balance,
            `Refund balance_after must be ${initialBal.balance}, got ${refundRows[0].balance_after}`,
          );

          const refundedBal = await pubCtx.db.getUserCreditBalance(user.userId);
          assert.equal(
            refundedBal.balance,
            initialBal.balance,
            `Balance must restore to ${initialBal.balance} after refund, got ${refundedBal.balance}`,
          );

          // Clear failure & retry
          pubCtx.fixture.setMediaRouteBehavior("/media/sample-1080p.mp4", null);
          retryJob = await createCompletedJobViaApi(pubCtx, user.client, {
            url: `${pubCtx.fixture.baseUrl}/media/sample-1080p.mp4?t4_retry=${Date.now()}`,
            mode: "video",
            quality: "1080p",
            formatId,
          });

          const dl = await user.client.downloadRange(retryJob.downloadUrl);
          assert.equal(dl.status, 200);
          fs.writeFileSync(tmp1080, dl.buffer);
          const ff = await pubCtx.helpers.probeMediaFile(tmp1080);
          const vStream = ff.streams.find((s) => s.codec_type === "video");
          assert.equal(vStream?.width, 1920);
          assert.equal(vStream?.height, 1080);
          assert.equal(vStream?.codec_name, "h264");

          const finalBal = await pubCtx.db.getUserCreditBalance(user.userId);
          assert.equal(
            finalBal.balance,
            initialBal.balance - 2,
            `Expected balance ${initialBal.balance - 2} after successful 1080p retry, got ${finalBal.balance}`,
          );
        } finally {
          pubCtx.fixture.setMediaRouteBehavior("/media/sample-1080p.mp4", null);
          fs.rmSync(tmp1080, { force: true });
          if (retryJob?.jobId) {
            await user.client
              .del(`/api/jobs/${retryJob.jobId}`, { jobToken: retryJob.jobToken })
              .catch(() => {});
          }
        }
      });
    },
  },
];
