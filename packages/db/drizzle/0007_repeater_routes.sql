CREATE TABLE "repeater_routes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repeater_id" uuid NOT NULL,
	"route_key" text NOT NULL,
	"route" jsonb NOT NULL,
	"source" text NOT NULL,
	"successes" integer DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"reply_ms_total" bigint DEFAULT 0 NOT NULL,
	"last_success_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repeater_routes_repeaterId_routeKey_unique" UNIQUE("repeater_id","route_key")
);
--> statement-breakpoint
ALTER TABLE "repeaters" ADD COLUMN "route" jsonb;--> statement-breakpoint
ALTER TABLE "repeaters" ADD COLUMN "route_reported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "repeaters" ADD COLUMN "route_next" jsonb;--> statement-breakpoint
ALTER TABLE "repeaters" ADD COLUMN "route_next_reason" text;--> statement-breakpoint
ALTER TABLE "repeaters" ADD COLUMN "route_fail_streak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "repeaters" ADD COLUMN "route_tried" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "repeater_routes" ADD CONSTRAINT "repeater_routes_repeater_id_repeaters_id_fk" FOREIGN KEY ("repeater_id") REFERENCES "public"."repeaters"("id") ON DELETE cascade ON UPDATE no action;