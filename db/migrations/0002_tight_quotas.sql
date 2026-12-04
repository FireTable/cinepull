UPDATE "role" SET "credit_limit" = 1, "updated_at" = NOW() WHERE "id" = 'guest';
--> statement-breakpoint
UPDATE "role" SET "credit_limit" = 2, "updated_at" = NOW() WHERE "id" = 'user';
