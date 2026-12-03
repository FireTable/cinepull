import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";

import { assertIsolatedTestDbUrl, getTestEnv } from "./env.mjs";

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolvePsqlBinary() {
  const envVal = process.env.PSQL_PATH?.trim();
  if (envVal && isExecutable(envVal)) {
    return envVal;
  }

  try {
    const resolved = execFileSync("which", ["psql"], { encoding: "utf8" }).trim();
    if (resolved) {
      const first = resolved.split(/\r?\n/)[0].trim();
      if (first && isExecutable(first)) return first;
    }
  } catch {
    // Check known macOS/Linux paths below.
  }

  const candidates = [
    "/opt/homebrew/opt/postgresql@16/bin/psql",
    "/opt/homebrew/bin/psql",
    "/usr/local/bin/psql",
    "/usr/bin/psql",
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export function assertSafeIdent(ident) {
  if (typeof ident !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
    throw new Error(`Unsafe SQL identifier: ${String(ident)}`);
  }
  return `"${ident}"`;
}

export function quoteLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Non-finite numeric SQL literal: ${String(value)}`);
    }
    return String(value);
  }
  if (value instanceof Date) {
    return `'${value.toISOString().replace(/'/g, "''")}'::timestamptz`;
  }
  if (typeof value === "object") {
    const json = JSON.stringify(value);
    return `'${json.replace(/'/g, "''")}'::jsonb`;
  }
  const str = String(value);
  if (str.includes("\\") || str.includes("\n") || str.includes("\r") || str.includes("\0")) {
    const escaped = str
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "''")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\0/g, "");
    return `E'${escaped}'`;
  }
  return `'${str.replace(/'/g, "''")}'`;
}

function runPsqlWithInput(psqlPath, databaseUrl, sqlInput, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(psqlPath, ["-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", databaseUrl], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`psql command timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code !== 0) {
        reject(new Error(`psql exited with code ${code}: ${stderr || stdout}`));
        return;
      }
      resolve({ stdout, stderr });
    });

    child.stdin.end(sqlInput);
  });
}

async function tryDynamicPostgres(databaseUrl) {
  try {
    const mod = await import("postgres");
    const factory = mod.default || mod;
    return factory(databaseUrl, { max: 1, onnotice: () => {} });
  } catch {
    return null;
  }
}

export function createDbHelper(databaseUrlOverride) {
  const testEnv = getTestEnv({ databaseUrl: databaseUrlOverride });
  const databaseUrl = assertIsolatedTestDbUrl(testEnv.databaseUrl);
  const psqlPath = resolvePsqlBinary();

  async function execSql(sqlText) {
    if (psqlPath) {
      await runPsqlWithInput(psqlPath, databaseUrl, `${sqlText.trim().replace(/;+$/, "")};`);
      return;
    }
    const sql = await tryDynamicPostgres(databaseUrl);
    if (!sql) {
      throw new Error("Neither `psql` binary nor `postgres` package is available.");
    }
    try {
      await sql.unsafe(sqlText);
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  async function queryJson(sqlText) {
    const clean = sqlText.trim().replace(/;+$/, "");
    const wrapped = `SELECT COALESCE(json_agg(t), '[]'::json) FROM (${clean}) t;`;

    if (psqlPath) {
      const { stdout } = await runPsqlWithInput(psqlPath, databaseUrl, wrapped);
      const trimmed = stdout.trim();
      if (!trimmed) return [];
      return JSON.parse(trimmed);
    }

    const sql = await tryDynamicPostgres(databaseUrl);
    if (!sql) {
      throw new Error("Neither `psql` binary nor `postgres` package is available.");
    }
    try {
      const rows = await sql.unsafe(clean);
      return Array.from(rows);
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  return {
    databaseUrl,
    psqlPath,
    execSql,
    queryJson,
    async ping() {
      try {
        const rows = await queryJson("SELECT 1 AS ok");
        return Array.isArray(rows) && rows[0]?.ok === 1;
      } catch {
        return false;
      }
    },
    async getTables() {
      const rows = await queryJson(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
      );
      return rows.map((r) => r.table_name);
    },
    async getRoles() {
      return queryJson('SELECT * FROM "role" ORDER BY id');
    },
    async getUserByEmail(email) {
      const rows = await queryJson(
        `SELECT * FROM "user" WHERE lower(email) = lower(${quoteLiteral(email)}) LIMIT 1`,
      );
      return rows[0] || null;
    },
    async getUserById(userId) {
      const rows = await queryJson(
        `SELECT * FROM "user" WHERE id = ${quoteLiteral(userId)} LIMIT 1`,
      );
      return rows[0] || null;
    },
    async getUserCreditBalance(userId) {
      const user = await this.getUserById(userId);
      const latest = await queryJson(
        `SELECT balance_after, delta, reason, created_at FROM "credit_ledger" WHERE user_id = ${quoteLiteral(userId)} ORDER BY created_at DESC, (reason = 'download_refund') DESC, id DESC LIMIT 1`,
      );
      const agg = await queryJson(
        `SELECT COALESCE(SUM(delta), 0)::int AS ledger_sum, COUNT(*)::int AS entry_count FROM "credit_ledger" WHERE user_id = ${quoteLiteral(userId)}`,
      );
      const bonusCredits = user ? Number(user.bonus_credits ?? 0) : 0;
      const ledgerSum = Number(agg[0]?.ledger_sum ?? 0);
      let balanceAfter;
      if (latest[0]) {
        balanceAfter = Number(latest[0].balance_after);
      } else if (user && user.role_id !== "admin") {
        let dailyLimit = 8;
        if (typeof user.daily_limit_override === "number") {
          dailyLimit = Math.max(0, user.daily_limit_override);
        } else {
          const starRows = await queryJson(
            `SELECT id FROM "user_missions" WHERE user_id = ${quoteLiteral(userId)} AND mission_key = 'github_star' LIMIT 1`,
          );
          if (starRows.length > 0) {
            dailyLimit = 20;
          } else {
            const roleRows = await queryJson(
              `SELECT credit_limit FROM "role" WHERE id = ${quoteLiteral(user.role_id)} LIMIT 1`,
            );
            if (typeof roleRows[0]?.credit_limit === "number") {
              dailyLimit = roleRows[0].credit_limit;
            }
          }
        }
        balanceAfter = dailyLimit + bonusCredits;
      } else {
        balanceAfter = bonusCredits;
      }
      return {
        userId,
        balance: balanceAfter,
        balanceAfter,
        ledgerSum,
        bonusCredits,
        entryCount: Number(agg[0]?.entry_count ?? 0),
        latestEntry: latest[0] || null,
      };
    },
    async getCreditLedger({ userId, guestIpHash, jobId, limit = 100 } = {}) {
      const clauses = [];
      if (userId) clauses.push(`user_id = ${quoteLiteral(userId)}`);
      if (guestIpHash) clauses.push(`guest_ip_hash = ${quoteLiteral(guestIpHash)}`);
      if (jobId) clauses.push(`job_id = ${quoteLiteral(jobId)}`);
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
      return queryJson(
        `SELECT * FROM "credit_ledger" ${where} ORDER BY created_at DESC, id DESC LIMIT ${safeLimit}`,
      );
    },
    async getJob(jobId) {
      const rows = await queryJson(
        `SELECT * FROM "jobs" WHERE id = ${quoteLiteral(jobId)} LIMIT 1`,
      );
      return rows[0] || null;
    },
    async getJobsByUrlHash(urlHash) {
      return queryJson(
        `SELECT * FROM "jobs" WHERE url_hash = ${quoteLiteral(urlHash)} ORDER BY created_at DESC`,
      );
    },
    async getDownloadLogs(filter = {}) {
      const clauses = [];
      if (filter.userId) clauses.push(`user_id = ${quoteLiteral(filter.userId)}`);
      if (filter.jobId) clauses.push(`job_id = ${quoteLiteral(filter.jobId)}`);
      if (filter.source) clauses.push(`source = ${quoteLiteral(filter.source)}`);
      if (filter.platform) clauses.push(`platform = ${quoteLiteral(filter.platform)}`);
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const safeLimit = Math.max(1, Math.min(1000, Number(filter.limit) || 100));
      return queryJson(
        `SELECT * FROM "download_logs" ${where} ORDER BY created_at DESC LIMIT ${safeLimit}`,
      );
    },
    async getUserMissions(userId) {
      return queryJson(
        `SELECT * FROM "user_missions" WHERE user_id = ${quoteLiteral(userId)} ORDER BY completed_at DESC`,
      );
    },
    async getApiKeysForUser(userId) {
      return queryJson(
        `SELECT * FROM "apikey" WHERE reference_id = ${quoteLiteral(userId)} ORDER BY created_at DESC`,
      );
    },
    async setJobFieldsForTest(jobId, fields = {}) {
      const sets = [];
      if (fields.expiresAt !== undefined) {
        sets.push(`expires_at = ${quoteLiteral(new Date(fields.expiresAt))}`);
      }
      if (fields.lastAccessedAt !== undefined) {
        sets.push(`last_accessed_at = ${quoteLiteral(new Date(fields.lastAccessedAt))}`);
      }
      if (fields.status !== undefined) {
        sets.push(`status = ${quoteLiteral(fields.status)}`);
      }
      if (fields.activeStreams !== undefined) {
        sets.push(`active_streams = ${quoteLiteral(Number(fields.activeStreams))}`);
      }
      if (fields.downloadCount !== undefined) {
        sets.push(`download_count = ${quoteLiteral(Number(fields.downloadCount))}`);
      }
      if (fields.fileSizeBytes !== undefined) {
        sets.push(`file_size_bytes = ${quoteLiteral(Number(fields.fileSizeBytes))}`);
      }
      if (sets.length === 0) return;
      sets.push("updated_at = NOW()");
      await execSql(`UPDATE "jobs" SET ${sets.join(", ")} WHERE id = ${quoteLiteral(jobId)}`);
    },
    async setUserRole(emailOrUserId, roleId) {
      const cond = String(emailOrUserId).includes("@")
        ? `lower(email) = lower(${quoteLiteral(emailOrUserId)})`
        : `id = ${quoteLiteral(emailOrUserId)}`;
      await execSql(
        `UPDATE "user" SET role_id = ${quoteLiteral(roleId)}, updated_at = NOW() WHERE ${cond}`,
      );
    },
    async setUserBanned(userId, banned) {
      await execSql(
        `UPDATE "user" SET banned = ${quoteLiteral(Boolean(banned))}, updated_at = NOW() WHERE id = ${quoteLiteral(userId)}`,
      );
    },
    async setUserEmailVerified(emailOrUserId, verified = true) {
      const cond = String(emailOrUserId).includes("@")
        ? `lower(email) = lower(${quoteLiteral(emailOrUserId)})`
        : `id = ${quoteLiteral(emailOrUserId)}`;
      await execSql(
        `UPDATE "user" SET email_verified = ${quoteLiteral(Boolean(verified))}, updated_at = NOW() WHERE ${cond}`,
      );
    },
    async setUserBonusCredits(userId, bonusCredits) {
      await execSql(
        `UPDATE "user" SET bonus_credits = ${quoteLiteral(Number(bonusCredits))}, updated_at = NOW() WHERE id = ${quoteLiteral(userId)}`,
      );
    },
    async linkGithubAccountForTest(
      userId,
      { githubAccountId, accessToken = "gho_e2e_test_token" } = {},
    ) {
      const acctId =
        githubAccountId ||
        `gh_${crypto.createHash("sha1").update(String(userId)).digest("hex").slice(0, 12)}`;
      const rowId = `acct_gh_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      await execSql(
        `DELETE FROM "account" WHERE user_id = ${quoteLiteral(userId)} AND provider_id = 'github';
         INSERT INTO "account" (id, account_id, provider_id, user_id, access_token, scope, created_at, updated_at)
         VALUES (${quoteLiteral(rowId)}, ${quoteLiteral(acctId)}, 'github', ${quoteLiteral(userId)}, ${quoteLiteral(accessToken)}, 'read:user', NOW(), NOW())`,
      );
      return { id: rowId, accountId: acctId, providerId: "github", userId, accessToken };
    },
    async truncateTestState() {
      await execSql(`
        BEGIN;
        DELETE FROM "download_logs";
        DELETE FROM "credit_ledger";
        DELETE FROM "user_missions";
        DELETE FROM "jobs";
        DELETE FROM "apikey";
        DELETE FROM "session";
        DELETE FROM "account";
        DELETE FROM "verification";
        DELETE FROM "user";
        COMMIT;
      `);
    },
  };
}
