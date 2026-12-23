ALTER TABLE "commands" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
-- What followed these has run, except where a settings change was left "applying": the server
-- finishes those once it starts.
UPDATE "commands" c SET "settled_at" = c."completed_at"
WHERE c."completed_at" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "config_change_sets" s WHERE s."id" = c."change_set_id" AND s."status" = 'applying'
  );--> statement-breakpoint
-- An edge named the line that got no reply, a new admin password included.
UPDATE "commands" SET "error" = 'No reply.'
WHERE "error" ~* '^No reply to "password\s' AND "error" NOT LIKE '%••••••%';--> statement-breakpoint
CREATE INDEX "commands_open_idx" ON "commands" USING btree ("queued_at") WHERE "commands"."status" in ('queued', 'sent', 'acked');--> statement-breakpoint
CREATE INDEX "commands_unsettled_idx" ON "commands" USING btree ("completed_at") WHERE "commands"."settled_at" is null;
