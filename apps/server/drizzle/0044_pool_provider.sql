ALTER TABLE "claude_account" ADD COLUMN IF NOT EXISTS "provider" text DEFAULT 'claude' NOT NULL;
