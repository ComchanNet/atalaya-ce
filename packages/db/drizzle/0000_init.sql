CREATE TYPE "public"."actor_kind" AS ENUM('user', 'system', 'edge');--> statement-breakpoint
CREATE TYPE "public"."change_set_status" AS ENUM('pending', 'applying', 'applied', 'partial', 'failed', 'conflict');--> statement-breakpoint
CREATE TYPE "public"."command_kind" AS ENUM('config.read', 'config.apply', 'cli', 'telemetry', 'discover', 'enrol', 'reboot');--> statement-breakpoint
CREATE TYPE "public"."command_origin" AS ENUM('user', 'scheduler', 'system');--> statement-breakpoint
CREATE TYPE "public"."command_status" AS ENUM('queued', 'sent', 'acked', 'succeeded', 'failed', 'timeout', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."edge_status" AS ENUM('never_connected', 'online', 'offline');--> statement-breakpoint
CREATE TYPE "public"."email_kind" AS ENUM('account_setup', 'password_reset', 'share_notice');--> statement-breakpoint
CREATE TYPE "public"."email_status" AS ENUM('sent', 'failed', 'logged');--> statement-breakpoint
CREATE TYPE "public"."grant_role" AS ENUM('admin', 'editor', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."radio_status" AS ENUM('draft', 'testing', 'test_failed', 'tested', 'active', 'error', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."radio_transport" AS ENUM('usb', 'tcp', 'simulated');--> statement-breakpoint
CREATE TYPE "public"."resource_type" AS ENUM('property', 'repeater');--> statement-breakpoint
CREATE TYPE "public"."snapshot_source" AS ENUM('read', 'apply', 'verify', 'drift');--> statement-breakpoint
CREATE TYPE "public"."technology" AS ENUM('meshcore');--> statement-breakpoint
CREATE TYPE "public"."telemetry_outcome" AS ENUM('ok', 'timeout', 'edge_offline', 'radio_offline', 'error');--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	"impersonated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"username" text,
	"display_username" text,
	"role" text DEFAULT 'user' NOT NULL,
	"banned" boolean DEFAULT false,
	"ban_reason" text,
	"ban_expires" timestamp with time zone,
	"must_change_password" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_username_unique" UNIQUE("username")
);
--> statement-breakpoint
CREATE TABLE "verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" text,
	"actor_kind" "actor_kind" NOT NULL,
	"action" text NOT NULL,
	"resource_type" text,
	"resource_id" text,
	"command_id" uuid,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip" "inet",
	"user_agent" text,
	"prev_hash" "bytea",
	"hash" "bytea" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "commands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repeater_id" uuid,
	"edge_id" uuid NOT NULL,
	"radio_id" uuid,
	"change_set_id" uuid,
	"kind" "command_kind" NOT NULL,
	"operations" jsonb NOT NULL,
	"status" "command_status" DEFAULT 'queued' NOT NULL,
	"requested_by" text,
	"origin" "command_origin" NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"acked_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"result" jsonb,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "config_change_sets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repeater_id" uuid NOT NULL,
	"requested_by" text,
	"base_snapshot_id" uuid,
	"changes" jsonb NOT NULL,
	"status" "change_set_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "config_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repeater_id" uuid NOT NULL,
	"technology" "technology" NOT NULL,
	"config" jsonb NOT NULL,
	"source" "snapshot_source" NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"command_id" uuid
);
--> statement-breakpoint
CREATE TABLE "edges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"status" "edge_status" DEFAULT 'never_connected' NOT NULL,
	"agent_version" text,
	"protocol_version" integer,
	"inventory" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"radio_set_version" integer DEFAULT 0 NOT NULL,
	"radio_set_applied_version" integer DEFAULT 0 NOT NULL,
	"last_seen_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "edges_keyPrefix_unique" UNIQUE("key_prefix")
);
--> statement-breakpoint
CREATE TABLE "email_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "email_kind" NOT NULL,
	"to_email" text NOT NULL,
	"postal_message_id" text,
	"postal_token" text,
	"status" "email_status" NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"resource_type" "resource_type" NOT NULL,
	"resource_id" uuid NOT NULL,
	"role" "grant_role" NOT NULL,
	"granted_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "grants_userId_resourceType_resourceId_unique" UNIQUE("user_id","resource_type","resource_id")
);
--> statement-breakpoint
CREATE TABLE "neighbour_snapshots" (
	"repeater_id" uuid NOT NULL,
	"collected_at" timestamp with time zone NOT NULL,
	"neighbours" jsonb NOT NULL,
	CONSTRAINT "neighbour_snapshots_repeater_id_collected_at_pk" PRIMARY KEY("repeater_id","collected_at")
);
--> statement-breakpoint
CREATE TABLE "properties" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"location" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "radios" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"edge_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"technology" "technology" NOT NULL,
	"transport" "radio_transport" NOT NULL,
	"transport_config" jsonb NOT NULL,
	"status" "radio_status" DEFAULT 'draft' NOT NULL,
	"self_public_key" text,
	"self_info" jsonb,
	"last_test_id" uuid,
	"last_tested_at" timestamp with time zone,
	"last_test_error" text,
	"confirmed_by" text,
	"confirmed_at" timestamp with time zone,
	"last_connected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "radios_ownerId_technology_selfPublicKey_unique" UNIQUE("owner_id","technology","self_public_key")
);
--> statement-breakpoint
CREATE TABLE "repeaters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"property_id" uuid,
	"radio_id" uuid NOT NULL,
	"technology" "technology" NOT NULL,
	"public_key" text NOT NULL,
	"name" text NOT NULL,
	"firmware_version" text,
	"trust_status" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"telemetry_enabled" boolean DEFAULT true NOT NULL,
	"telemetry_interval_min" integer DEFAULT 60 NOT NULL,
	"current_snapshot_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repeaters_ownerId_technology_publicKey_unique" UNIQUE("owner_id","technology","public_key")
);
--> statement-breakpoint
CREATE TABLE "telemetry_samples" (
	"repeater_id" uuid NOT NULL,
	"collected_at" timestamp with time zone NOT NULL,
	"outcome" "telemetry_outcome" NOT NULL,
	"battery_mv" integer,
	"noise_floor" integer,
	"last_rssi" integer,
	"last_snr" real,
	"uptime_s" integer,
	"tx_airtime_s" integer,
	"rx_airtime_s" integer,
	"packets_recv" integer,
	"packets_sent" integer,
	"tx_queue_len" integer,
	"err_events" integer,
	"extra" jsonb,
	CONSTRAINT "telemetry_samples_repeater_id_collected_at_pk" PRIMARY KEY("repeater_id","collected_at")
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_repeater_id_repeaters_id_fk" FOREIGN KEY ("repeater_id") REFERENCES "public"."repeaters"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_edge_id_edges_id_fk" FOREIGN KEY ("edge_id") REFERENCES "public"."edges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_radio_id_radios_id_fk" FOREIGN KEY ("radio_id") REFERENCES "public"."radios"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_change_set_id_config_change_sets_id_fk" FOREIGN KEY ("change_set_id") REFERENCES "public"."config_change_sets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_change_sets" ADD CONSTRAINT "config_change_sets_repeater_id_repeaters_id_fk" FOREIGN KEY ("repeater_id") REFERENCES "public"."repeaters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_change_sets" ADD CONSTRAINT "config_change_sets_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_change_sets" ADD CONSTRAINT "config_change_sets_base_snapshot_id_config_snapshots_id_fk" FOREIGN KEY ("base_snapshot_id") REFERENCES "public"."config_snapshots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_snapshots" ADD CONSTRAINT "config_snapshots_repeater_id_repeaters_id_fk" FOREIGN KEY ("repeater_id") REFERENCES "public"."repeaters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "edges" ADD CONSTRAINT "edges_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "neighbour_snapshots" ADD CONSTRAINT "neighbour_snapshots_repeater_id_repeaters_id_fk" FOREIGN KEY ("repeater_id") REFERENCES "public"."repeaters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "properties" ADD CONSTRAINT "properties_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "radios" ADD CONSTRAINT "radios_edge_id_edges_id_fk" FOREIGN KEY ("edge_id") REFERENCES "public"."edges"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "radios" ADD CONSTRAINT "radios_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "radios" ADD CONSTRAINT "radios_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repeaters" ADD CONSTRAINT "repeaters_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repeaters" ADD CONSTRAINT "repeaters_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repeaters" ADD CONSTRAINT "repeaters_radio_id_radios_id_fk" FOREIGN KEY ("radio_id") REFERENCES "public"."radios"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repeaters" ADD CONSTRAINT "repeaters_current_snapshot_id_config_snapshots_id_fk" FOREIGN KEY ("current_snapshot_id") REFERENCES "public"."config_snapshots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "accounts_user_id_index" ON "accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_user_id_index" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "verifications_identifier_index" ON "verifications" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "audit_events_resource_type_resource_id_index" ON "audit_events" USING btree ("resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "audit_events_actor_user_id_index" ON "audit_events" USING btree ("actor_user_id");--> statement-breakpoint
CREATE INDEX "commands_edge_id_status_index" ON "commands" USING btree ("edge_id","status");--> statement-breakpoint
CREATE INDEX "commands_repeater_id_queued_at_index" ON "commands" USING btree ("repeater_id","queued_at");--> statement-breakpoint
CREATE INDEX "config_change_sets_repeater_id_created_at_index" ON "config_change_sets" USING btree ("repeater_id","created_at");--> statement-breakpoint
CREATE INDEX "config_snapshots_repeater_id_captured_at_index" ON "config_snapshots" USING btree ("repeater_id","captured_at");--> statement-breakpoint
CREATE INDEX "edges_owner_id_index" ON "edges" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "email_deliveries_to_email_index" ON "email_deliveries" USING btree ("to_email");--> statement-breakpoint
CREATE INDEX "grants_resource_type_resource_id_index" ON "grants" USING btree ("resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "properties_owner_id_index" ON "properties" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "radios_edge_id_index" ON "radios" USING btree ("edge_id");--> statement-breakpoint
CREATE INDEX "repeaters_radio_id_index" ON "repeaters" USING btree ("radio_id");--> statement-breakpoint
CREATE INDEX "repeaters_property_id_index" ON "repeaters" USING btree ("property_id");