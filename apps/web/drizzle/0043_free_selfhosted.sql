DROP TABLE IF EXISTS "subscription" CASCADE;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "device_limit" integer;--> statement-breakpoint
ALTER TABLE "user_settings" DROP COLUMN IF EXISTS "free_device_limit";--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN IF EXISTS "stripe_customer_id";
