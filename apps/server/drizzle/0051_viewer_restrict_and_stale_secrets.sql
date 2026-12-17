-- A viewer is an account only by its link to the account it reads: with the link set to NULL it
-- became an ordinary read-write account the moment its owner was deleted. The owner's deletion now
-- removes its viewers first (deleteViewersOf), and this constraint refuses any path that forgets to.
ALTER TABLE "user_settings" DROP CONSTRAINT "user_settings_viewer_of_user_id_fk";
--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_viewer_of_user_id_fk" FOREIGN KEY ("viewer_of") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
-- The manual sessionKey flow ended with migration 0017 and nothing reads these columns, but the
-- claude.ai session keys it stored stayed in the table, and in every backup, as plain text.
UPDATE "user_settings"
SET "claude_session_key" = NULL, "claude_org_id" = NULL
WHERE "claude_session_key" IS NOT NULL OR "claude_org_id" IS NOT NULL;
--> statement-breakpoint
-- The server confirms no address. Migration 0013 marked every password account of its day verified
-- to let it link a GitHub or Google login; those logins are gone, nothing reads the flag, and a
-- flag left true would vouch for an address nobody proved the day some feature starts to read it.
UPDATE "user" SET "email_verified" = false WHERE "email_verified" = true;
