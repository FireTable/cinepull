ALTER TABLE "credit_ledger" DROP CONSTRAINT IF EXISTS "credit_ledger_reason_check";
--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_reason_check" CHECK ("credit_ledger"."reason" IN ('download_precharge', 'download_refund', 'mission_github_star', 'mission_github_star_comfy_colab_kit', 'mission_github_star_project_xiaochun', 'mission_hd_upgrade', 'mission_x_follow', 'daily_reset', 'admin_adjust'));
--> statement-breakpoint
ALTER TABLE "user_missions" DROP CONSTRAINT IF EXISTS "user_missions_key_check";
--> statement-breakpoint
ALTER TABLE "user_missions" ADD CONSTRAINT "user_missions_key_check" CHECK ("user_missions"."mission_key" IN ('github_star', 'github_star_comfy_colab_kit', 'github_star_project_xiaochun', 'hd_upgrade', 'x_follow'));
