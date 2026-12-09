-- Apply after 004_keepalive_2026_schema.sql.
-- Add `pulse` to the Data API exposed schemas before cutover, then remove `keepalive_2026` afterward.
BEGIN;
SET LOCAL lock_timeout = '10s';

DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'keepalive_2026') THEN
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'pulse') THEN
      RAISE EXCEPTION 'Both keepalive_2026 and pulse schemas exist';
    END IF;
    ALTER SCHEMA keepalive_2026 RENAME TO pulse;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'pulse') THEN
    RAISE EXCEPTION 'Expected pulse schema to exist';
  END IF;

  IF to_regclass('pulse.my_keepalive_logs') IS NOT NULL THEN
    IF to_regclass('pulse.pulse_logs') IS NOT NULL THEN
      RAISE EXCEPTION 'Both my_keepalive_logs and pulse_logs exist in pulse schema';
    END IF;
    ALTER TABLE pulse.my_keepalive_logs RENAME TO pulse_logs;
  END IF;

  IF to_regclass('pulse.my_keepalive_logs_id_seq') IS NOT NULL THEN
    ALTER SEQUENCE pulse.my_keepalive_logs_id_seq RENAME TO pulse_logs_id_seq;
  END IF;

  IF to_regclass('pulse.my_keepalive_logs_pkey') IS NOT NULL THEN
    ALTER INDEX pulse.my_keepalive_logs_pkey RENAME TO pulse_logs_pkey;
  END IF;

  IF to_regclass('pulse.my_keepalive_logs_ping_time_idx') IS NOT NULL THEN
    ALTER INDEX pulse.my_keepalive_logs_ping_time_idx RENAME TO pulse_logs_ping_time_idx;
  END IF;

  IF to_regclass('pulse.my_keepalive_request_id') IS NOT NULL THEN
    ALTER INDEX pulse.my_keepalive_request_id RENAME TO pulse_logs_request_id;
  END IF;
END;
$migration$;

REVOKE ALL ON SCHEMA pulse FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA pulse TO service_role;

ALTER TABLE pulse.pulse_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS keepalive_no_client_access ON pulse.pulse_logs;
DROP POLICY IF EXISTS pulse_no_client_access ON pulse.pulse_logs;
CREATE POLICY pulse_no_client_access ON pulse.pulse_logs
  FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

REVOKE ALL ON TABLE pulse.pulse_logs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON TABLE pulse.pulse_logs TO service_role;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA pulse FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA pulse TO service_role;

DROP FUNCTION IF EXISTS pulse.prune_keepalive_logs(integer, integer);

CREATE OR REPLACE FUNCTION pulse.prune_pulse_logs(max_age_days integer DEFAULT NULL, max_rows integer DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF (max_age_days IS NULL) = (max_rows IS NULL) THEN
    RAISE EXCEPTION 'Specify exactly one retention rule';
  END IF;
  IF max_age_days IS NOT NULL AND (max_age_days < 3 OR max_age_days > 36500) THEN
    RAISE EXCEPTION 'Invalid max_age_days';
  END IF;
  IF max_rows IS NOT NULL AND max_rows < 12 THEN
    RAISE EXCEPTION 'Invalid max_rows';
  END IF;
  IF max_age_days IS NOT NULL THEN
    DELETE FROM pulse.pulse_logs
    WHERE ping_time < (statement_timestamp() AT TIME ZONE 'UTC') - make_interval(days => max_age_days)
      AND ping_time < (statement_timestamp() AT TIME ZONE 'UTC') - interval '15 minutes';
  ELSE
    DELETE FROM pulse.pulse_logs
    WHERE id IN (
      SELECT id FROM (
        SELECT id, row_number() OVER (ORDER BY ping_time DESC, id DESC) AS rn
        FROM pulse.pulse_logs
      ) AS ranked WHERE rn > max_rows
    ) AND ping_time < (statement_timestamp() AT TIME ZONE 'UTC') - interval '15 minutes';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION pulse.prune_pulse_logs(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pulse.prune_pulse_logs(integer, integer) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
