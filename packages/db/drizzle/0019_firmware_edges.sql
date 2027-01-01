ALTER TYPE "public"."radio_transport" ADD VALUE 'onboard';--> statement-breakpoint
ALTER TABLE "edges" ADD COLUMN "device" jsonb;--> statement-breakpoint
ALTER TABLE "edges" ADD COLUMN "device_radio_removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "radios" ADD COLUMN "device_config" jsonb;--> statement-breakpoint
ALTER TABLE "radios" ADD COLUMN "device_change" jsonb;--> statement-breakpoint
ALTER TABLE "radios" ADD COLUMN "device_status" jsonb;