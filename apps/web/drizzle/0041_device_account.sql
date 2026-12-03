CREATE TABLE "device_account" (
	"device_id" text NOT NULL,
	"claude_account_id" text NOT NULL,
	"seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "device_account_device_id_claude_account_id_pk" PRIMARY KEY("device_id","claude_account_id")
);
--> statement-breakpoint
ALTER TABLE "device_account" ADD CONSTRAINT "device_account_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_account" ADD CONSTRAINT "device_account_claude_account_id_claude_account_id_fk" FOREIGN KEY ("claude_account_id") REFERENCES "public"."claude_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Each device starts on the one account it is bound to now, so no slot moves until its next limits post.
INSERT INTO "device_account" ("device_id", "claude_account_id", "seen_at") SELECT "id", "claude_account_id", coalesce("last_seen_at", now()) FROM "devices" WHERE "claude_account_id" IS NOT NULL ON CONFLICT DO NOTHING;
