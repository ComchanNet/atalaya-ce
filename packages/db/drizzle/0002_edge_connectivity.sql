CREATE TYPE "public"."command_priority" AS ENUM('interactive', 'apply', 'read', 'telemetry');--> statement-breakpoint
CREATE TYPE "public"."radio_link_status" AS ENUM('connecting', 'connected', 'disconnected', 'error');--> statement-breakpoint
CREATE TABLE "discovered_nodes" (
	"radio_id" uuid NOT NULL,
	"public_key" text NOT NULL,
	"name" text NOT NULL,
	"node_type" text NOT NULL,
	"last_advert_at" timestamp with time zone,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discovered_nodes_radio_id_public_key_pk" PRIMARY KEY("radio_id","public_key")
);
--> statement-breakpoint
ALTER TABLE "commands" ADD COLUMN "target_public_key" text;--> statement-breakpoint
ALTER TABLE "commands" ADD COLUMN "priority" "command_priority" DEFAULT 'read' NOT NULL;--> statement-breakpoint
ALTER TABLE "commands" ADD COLUMN "timeout_ms" integer DEFAULT 60000 NOT NULL;--> statement-breakpoint
ALTER TABLE "radios" ADD COLUMN "link_status" "radio_link_status" DEFAULT 'disconnected' NOT NULL;--> statement-breakpoint
ALTER TABLE "radios" ADD COLUMN "link_error" text;--> statement-breakpoint
ALTER TABLE "radios" ADD COLUMN "link_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "discovered_nodes" ADD CONSTRAINT "discovered_nodes_radio_id_radios_id_fk" FOREIGN KEY ("radio_id") REFERENCES "public"."radios"("id") ON DELETE cascade ON UPDATE no action;