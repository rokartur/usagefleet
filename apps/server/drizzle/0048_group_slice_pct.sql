ALTER TABLE "groups" ADD COLUMN "slice_pct" real DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "session_cost_limit_usd" real;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "weekly_cost_limit_usd" real;--> statement-breakpoint
UPDATE "groups" AS g SET "slice_pct" = round(100.0 * g."slice_weight" / t."total", 1)
FROM (SELECT "owner_id", sum("slice_weight") AS "total" FROM "groups" WHERE NOT "watch_only" GROUP BY "owner_id") AS t
WHERE g."owner_id" = t."owner_id" AND NOT g."watch_only"
  -- Weights that add up to nothing have no proportion: those groups keep the default of 100 instead
  -- of stopping the migration, and the server with it, on a division by zero.
  AND t."total" > 0;