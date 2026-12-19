CREATE TYPE "public"."broker_auth" AS ENUM('none', 'password', 'token');--> statement-breakpoint
CREATE TABLE "mqtt_brokers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"auth" "broker_auth" DEFAULT 'none' NOT NULL,
	"username" text,
	"password_sealed" text,
	"token_audience" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "radio_observer_brokers" (
	"radio_id" uuid NOT NULL,
	"broker_id" uuid NOT NULL,
	CONSTRAINT "radio_observer_brokers_radio_id_broker_id_pk" PRIMARY KEY("radio_id","broker_id")
);
--> statement-breakpoint
ALTER TABLE "radios" ADD COLUMN "observer_region" text;--> statement-breakpoint
ALTER TABLE "radios" ADD COLUMN "observer_status" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "mqtt_brokers" ADD CONSTRAINT "mqtt_brokers_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "radio_observer_brokers" ADD CONSTRAINT "radio_observer_brokers_radio_id_radios_id_fk" FOREIGN KEY ("radio_id") REFERENCES "public"."radios"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "radio_observer_brokers" ADD CONSTRAINT "radio_observer_brokers_broker_id_mqtt_brokers_id_fk" FOREIGN KEY ("broker_id") REFERENCES "public"."mqtt_brokers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mqtt_brokers_owner_id_index" ON "mqtt_brokers" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "radio_observer_brokers_broker_id_index" ON "radio_observer_brokers" USING btree ("broker_id");