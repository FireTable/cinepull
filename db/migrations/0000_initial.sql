CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "apikey" (
	"id" text PRIMARY KEY NOT NULL,
	"config_id" text DEFAULT 'default' NOT NULL,
	"name" text,
	"start" text,
	"reference_id" text NOT NULL,
	"prefix" text,
	"key" text NOT NULL,
	"refill_interval" integer,
	"refill_amount" integer,
	"last_refill_at" timestamp,
	"enabled" boolean DEFAULT true,
	"rate_limit_enabled" boolean DEFAULT true,
	"rate_limit_time_window" integer DEFAULT 86400000,
	"rate_limit_max" integer DEFAULT 10,
	"request_count" integer DEFAULT 0,
	"remaining" integer,
	"last_request" timestamp,
	"expires_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"permissions" text,
	"metadata" text
);
--> statement-breakpoint
CREATE TABLE "role" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"credit_limit" integer,
	"window_hours" integer DEFAULT 24 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "role" ("id", "name", "credit_limit", "window_hours") VALUES
	('guest', 'Guest', 1, 24),
	('user', 'User', 2, 24),
	('admin', 'Admin', NULL, 24)
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"role_id" text DEFAULT 'user' NOT NULL,
	"banned" boolean DEFAULT false NOT NULL,
	"bonus_credits" integer DEFAULT 0 NOT NULL,
	"daily_limit_override" integer,
	"max_quality_override" text,
	"max_concurrency_override" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email"),
	CONSTRAINT "user_bonus_credits_non_neg" CHECK ("user"."bonus_credits" >= 0)
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"api_key_id" text,
	"client_ip_hash" text NOT NULL,
	"source" text NOT NULL,
	"platform" text NOT NULL,
	"original_url" text NOT NULL,
	"canonical_url" text NOT NULL,
	"url_hash" text NOT NULL,
	"title" text,
	"author" text,
	"duration_sec" integer,
	"mode" text NOT NULL,
	"quality" text NOT NULL,
	"format_label" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"progress_pct" integer DEFAULT 0 NOT NULL,
	"speed_text" text,
	"error_code" text,
	"error_message" text,
	"credit_cost" integer DEFAULT 0 NOT NULL,
	"storage_mode" text DEFAULT 'local' NOT NULL,
	"file_path" text,
	"file_name" text,
	"mime_type" text,
	"file_size_bytes" bigint,
	"cache_hit" boolean DEFAULT false NOT NULL,
	"download_count" integer DEFAULT 0 NOT NULL,
	"max_downloads" integer DEFAULT 3 NOT NULL,
	"active_streams" integer DEFAULT 0 NOT NULL,
	"hmac_nonce" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_accessed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_source_check" CHECK ("jobs"."source" IN ('web', 'mcp', 'api')),
	CONSTRAINT "jobs_mode_check" CHECK ("jobs"."mode" IN ('video', 'audio', 'text')),
	CONSTRAINT "jobs_status_check" CHECK ("jobs"."status" IN ('queued', 'probing', 'downloading', 'merging', 'uploading', 'completed', 'failed', 'deleted', 'expired')),
	CONSTRAINT "jobs_storage_mode_check" CHECK ("jobs"."storage_mode" IN ('local', 'r2')),
	CONSTRAINT "jobs_progress_pct_check" CHECK ("jobs"."progress_pct" >= 0 AND "jobs"."progress_pct" <= 100),
	CONSTRAINT "jobs_credit_cost_check" CHECK ("jobs"."credit_cost" >= 0),
	CONSTRAINT "jobs_max_downloads_check" CHECK ("jobs"."max_downloads" > 0),
	CONSTRAINT "jobs_download_count_check" CHECK ("jobs"."download_count" >= 0 AND "jobs"."download_count" <= "jobs"."max_downloads"),
	CONSTRAINT "jobs_active_streams_check" CHECK ("jobs"."active_streams" >= 0)
);
--> statement-breakpoint
CREATE TABLE "credit_ledger" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"guest_ip_hash" text,
	"api_key_id" text,
	"job_id" text,
	"delta" integer NOT NULL,
	"reason" text NOT NULL,
	"balance_after" integer NOT NULL,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_ledger_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "credit_ledger_balance_non_neg" CHECK ("credit_ledger"."balance_after" >= 0),
	CONSTRAINT "credit_ledger_actor_present" CHECK ("credit_ledger"."user_id" IS NOT NULL OR "credit_ledger"."guest_ip_hash" IS NOT NULL),
	CONSTRAINT "credit_ledger_reason_check" CHECK ("credit_ledger"."reason" IN ('download_precharge', 'download_refund', 'mission_github_star', 'mission_github_star_comfy_colab_kit', 'mission_github_star_project_xiaochun', 'mission_hd_upgrade', 'mission_x_follow', 'daily_reset', 'admin_adjust'))
);
--> statement-breakpoint
CREATE TABLE "download_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"api_key_id" text,
	"job_id" text,
	"source" text NOT NULL,
	"platform" text NOT NULL,
	"url_hash" text NOT NULL,
	"quality" text NOT NULL,
	"size_bytes" bigint,
	"duration_ms" integer,
	"credit_delta" integer DEFAULT 0 NOT NULL,
	"cache_hit" boolean DEFAULT false NOT NULL,
	"error_code" text,
	"client_ip_hash" text NOT NULL,
	"cleanup_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_missions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"mission_key" text NOT NULL,
	"status" text DEFAULT 'completed' NOT NULL,
	"credits_awarded" integer NOT NULL,
	"metadata" jsonb,
	"completed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_missions_user_mission_unique" UNIQUE("user_id","mission_key"),
	CONSTRAINT "user_missions_key_check" CHECK ("user_missions"."mission_key" IN ('github_star', 'github_star_comfy_colab_kit', 'github_star_project_xiaochun', 'hd_upgrade', 'x_follow')),
	CONSTRAINT "user_missions_credits_non_neg" CHECK ("user_missions"."credits_awarded" >= 0)
);
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apikey" ADD CONSTRAINT "apikey_reference_id_user_id_fk" FOREIGN KEY ("reference_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_role_id_role_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."role"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_api_key_id_apikey_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."apikey"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_api_key_id_apikey_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."apikey"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "download_logs" ADD CONSTRAINT "download_logs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "download_logs" ADD CONSTRAINT "download_logs_api_key_id_apikey_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."apikey"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "download_logs" ADD CONSTRAINT "download_logs_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_missions" ADD CONSTRAINT "user_missions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "apikey_configId_idx" ON "apikey" USING btree ("config_id");--> statement-breakpoint
CREATE INDEX "apikey_referenceId_idx" ON "apikey" USING btree ("reference_id");--> statement-breakpoint
CREATE INDEX "apikey_key_idx" ON "apikey" USING btree ("key");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "jobs_dedup_idx" ON "jobs" USING btree ("url_hash","mode","quality","status","expires_at");--> statement-breakpoint
CREATE INDEX "jobs_sweep_idx" ON "jobs" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "jobs_lru_idx" ON "jobs" USING btree ("status","last_accessed_at");--> statement-breakpoint
CREATE INDEX "jobs_user_created_idx" ON "jobs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "jobs_ip_created_idx" ON "jobs" USING btree ("client_ip_hash","created_at");--> statement-breakpoint
CREATE INDEX "credit_ledger_user_created_idx" ON "credit_ledger" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "credit_ledger_guest_created_idx" ON "credit_ledger" USING btree ("guest_ip_hash","created_at");--> statement-breakpoint
CREATE INDEX "credit_ledger_job_idx" ON "credit_ledger" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "download_logs_user_created_idx" ON "download_logs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "download_logs_ip_created_idx" ON "download_logs" USING btree ("client_ip_hash","created_at");--> statement-breakpoint
CREATE INDEX "download_logs_created_idx" ON "download_logs" USING btree ("created_at");