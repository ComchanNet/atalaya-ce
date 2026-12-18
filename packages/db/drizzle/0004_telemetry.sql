ALTER TABLE "telemetry_samples" ADD COLUMN "temperature_c" real;--> statement-breakpoint
-- Rebuilt with temperature and airtime, and real-time: queries include the not yet materialized
-- recent days, so a year-long chart reaches today.
SELECT remove_continuous_aggregate_policy('telemetry_daily', if_exists => TRUE);
--> statement-breakpoint
DROP MATERIALIZED VIEW IF EXISTS telemetry_daily;
--> statement-breakpoint
CREATE MATERIALIZED VIEW telemetry_daily
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT
  repeater_id,
  time_bucket(INTERVAL '1 day', collected_at) AS day,
  count(*) AS samples,
  count(*) FILTER (WHERE outcome = 'ok') AS ok_samples,
  avg(battery_mv) AS battery_mv_avg,
  min(battery_mv) AS battery_mv_min,
  max(battery_mv) AS battery_mv_max,
  avg(temperature_c) AS temperature_c_avg,
  min(temperature_c) AS temperature_c_min,
  max(temperature_c) AS temperature_c_max,
  avg(noise_floor) AS noise_floor_avg,
  min(noise_floor) AS noise_floor_min,
  max(noise_floor) AS noise_floor_max,
  avg(last_rssi) AS last_rssi_avg,
  avg(last_snr) AS last_snr_avg,
  max(uptime_s) AS uptime_s_max,
  max(packets_recv) AS packets_recv_max,
  max(packets_sent) AS packets_sent_max,
  max(tx_airtime_s) AS tx_airtime_s_max,
  max(rx_airtime_s) AS rx_airtime_s_max,
  max(tx_queue_len) AS tx_queue_len_max,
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
