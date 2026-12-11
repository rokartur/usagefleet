ALTER TABLE "claude_account" ADD COLUMN "oauth_sealed" text;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "pool_enabled" boolean DEFAULT false NOT NULL;