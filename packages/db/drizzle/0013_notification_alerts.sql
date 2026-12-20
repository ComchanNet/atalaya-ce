CREATE TABLE "alert_states" (
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"condition" text NOT NULL,
	"active" boolean NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"cleared_at" timestamp with time zone,
	CONSTRAINT "alert_states_resource_type_resource_id_condition_pk" PRIMARY KEY("resource_type","resource_id","condition")
);
--> statement-breakpoint
CREATE TABLE "user_alert_states" (
	"user_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"condition" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"notified_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_alert_states_user_id_resource_type_resource_id_condition_pk" PRIMARY KEY("user_id","resource_type","resource_id","condition")
);
--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "threshold_hours" integer;--> statement-breakpoint
ALTER TABLE "repeaters" ADD COLUMN "last_reply_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_alert_states" ADD CONSTRAINT "user_alert_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_alert_states_resource_type_resource_id_condition_index" ON "user_alert_states" USING btree ("resource_type","resource_id","condition");--> statement-breakpoint
CREATE INDEX "repeaters_last_reply_at_index" ON "repeaters" USING btree ("last_reply_at");--> statement-breakpoint
-- Repeaters that answered before this column existed start from when they were last heard, so they do not all look quiet at once.
UPDATE "repeaters" SET "last_reply_at" = "last_seen_at";
