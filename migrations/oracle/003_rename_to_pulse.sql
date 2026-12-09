-- Apply after 001_create_keepalive_log.sql (and 002 for legacy installations).
-- Atomically renames KEEPALIVE_LOG and its indexes to PULSE_LOGS while preserving all rows and sequences.
DECLARE
  v_old_tbl NUMBER := 0;
  v_new_tbl NUMBER := 0;
  v_idx     NUMBER := 0;
BEGIN
  SELECT COUNT(*) INTO v_old_tbl FROM user_tables WHERE table_name = 'KEEPALIVE_LOG';
  SELECT COUNT(*) INTO v_new_tbl FROM user_tables WHERE table_name = 'PULSE_LOGS';

  IF v_old_tbl = 1 AND v_new_tbl = 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE keepalive_log RENAME TO pulse_logs';
  ELSIF v_old_tbl = 1 AND v_new_tbl = 1 THEN
    RAISE_APPLICATION_ERROR(-20001, 'Both KEEPALIVE_LOG and PULSE_LOGS exist');
  END IF;

  SELECT COUNT(*) INTO v_idx FROM user_indexes WHERE index_name = 'KEEPALIVE_LOG_PING_TIME_IDX';
  IF v_idx = 1 THEN
    EXECUTE IMMEDIATE 'ALTER INDEX keepalive_log_ping_time_idx RENAME TO pulse_logs_ping_time_idx';
  END IF;

  SELECT COUNT(*) INTO v_idx FROM user_indexes WHERE index_name = 'KEEPALIVE_REQUEST_ID';
  IF v_idx = 1 THEN
    EXECUTE IMMEDIATE 'ALTER INDEX keepalive_request_id RENAME TO pulse_logs_request_id';
  END IF;
END;
/
