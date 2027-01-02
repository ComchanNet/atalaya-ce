ALTER TYPE "public"."command_kind" ADD VALUE 'neighbours';--> statement-breakpoint
ALTER TABLE "neighbour_snapshots" ADD COLUMN "outcome" "telemetry_outcome" DEFAULT 'ok' NOT NULL;--> statement-breakpoint
ALTER TABLE "neighbour_snapshots" ADD COLUMN "complete" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "neighbour_snapshots" ADD COLUMN "total" integer;--> statement-breakpoint
ALTER TABLE "neighbour_snapshots" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "neighbour_snapshots" ADD COLUMN "command_id" uuid;--> statement-breakpoint
ALTER TABLE "neighbour_snapshots" ADD COLUMN "error" text;--> statement-breakpoint
ALTER TABLE "repeaters" ADD COLUMN "neighbours_enabled" boolean DEFAULT true NOT NULL;