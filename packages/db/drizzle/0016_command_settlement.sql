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
CREATE INDEX "commands_unsettled_idx" ON "commands" USING btree ("completed_at") WHERE "commands"."settled_at" is null;--> statement-breakpoint
CREATE TYPE "public"."battery_type" AS ENUM('li_ion', 'lifepo4', 'none');--> statement-breakpoint
ALTER TABLE "repeaters" ADD COLUMN "battery" "battery_type" DEFAULT 'li_ion' NOT NULL;--> statement-breakpoint
-- The daily summary was refreshed for the last 3 days only, so days before a rebuild (0004) or a
-- longer stop of this job were never summarized, and the one-year chart lacked them. The window now
-- covers what the samples do (13 months), less a margin so a day whose samples are being dropped is
-- never summarized again. Only days that changed are worked out again, so later runs stay short.
SELECT remove_continuous_aggregate_policy('telemetry_daily', if_exists => TRUE);--> statement-breakpoint
SELECT add_continuous_aggregate_policy('telemetry_daily',
  start_offset => INTERVAL '380 days',
  end_offset => INTERVAL '1 hour',
  schedule_interval => INTERVAL '1 hour',
  if_not_exists => TRUE);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "locale" text;--> statement-breakpoint
ALTER TABLE "notification_settings" ADD COLUMN "seen_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "notifications_user_id_created_at_index" ON "notifications" USING btree ("user_id","created_at");
