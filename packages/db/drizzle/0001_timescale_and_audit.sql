-- TimescaleDB setup for telemetry, and the append-only rule for the audit log.
CREATE EXTENSION IF NOT EXISTS timescaledb;
--> statement-breakpoint
SELECT create_hypertable('telemetry_samples', by_range('collected_at', INTERVAL '30 days'), if_not_exists => TRUE);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS telemetry_samples_collected_at_idx ON telemetry_samples (collected_at DESC);
--> statement-breakpoint
-- Daily min/max/avg per repeater, for charts longer than 30 days. Kept after raw rows expire.
CREATE MATERIALIZED VIEW telemetry_daily
WITH (timescaledb.continuous) AS
SELECT
  repeater_id,
  time_bucket(INTERVAL '1 day', collected_at) AS day,
  count(*) AS samples,
  count(*) FILTER (WHERE outcome = 'ok') AS ok_samples,
  avg(battery_mv) AS battery_mv_avg,
  min(battery_mv) AS battery_mv_min,
  max(battery_mv) AS battery_mv_max,
  avg(noise_floor) AS noise_floor_avg,
  min(noise_floor) AS noise_floor_min,
  max(noise_floor) AS noise_floor_max,
  avg(last_rssi) AS last_rssi_avg,
  avg(last_snr) AS last_snr_avg,
  max(uptime_s) AS uptime_s_max,
  max(packets_recv) AS packets_recv_max,
  max(packets_sent) AS packets_sent_max,
  max(err_events) AS err_events_max
FROM telemetry_samples
GROUP BY repeater_id, day
WITH NO DATA;
--> statement-breakpoint
SELECT add_continuous_aggregate_policy('telemetry_daily',
  start_offset => INTERVAL '3 days',
  end_offset => INTERVAL '1 hour',
  schedule_interval => INTERVAL '1 hour',
  if_not_exists => TRUE);
--> statement-breakpoint
ALTER TABLE telemetry_samples SET (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'repeater_id',
  timescaledb.compress_orderby = 'collected_at DESC'
);
--> statement-breakpoint
SELECT add_compression_policy('telemetry_samples', INTERVAL '30 days', if_not_exists => TRUE);
--> statement-breakpoint
SELECT add_retention_policy('telemetry_samples', INTERVAL '13 months', if_not_exists => TRUE);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only (% rejected)', TG_OP;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_events_append_only
BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
--> statement-breakpoint
CREATE TRIGGER audit_events_no_truncate
BEFORE TRUNCATE ON audit_events
FOR EACH STATEMENT EXECUTE FUNCTION audit_events_append_only();
