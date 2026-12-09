-- Apply after 001_create_keepalive_logs.sql (and 002 for legacy installations).
-- Atomically moves keepalive.keepalive_logs to pulse.pulse_logs while preserving all rows and AUTO_INCREMENT.
CREATE DATABASE IF NOT EXISTS `pulse` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

RENAME TABLE `keepalive`.`keepalive_logs` TO `pulse`.`pulse_logs`;

ALTER TABLE `pulse`.`pulse_logs`
  RENAME INDEX `keepalive_request_id` TO `pulse_logs_request_id`,
  RENAME INDEX `keepalive_latest` TO `pulse_logs_latest`;

-- Grant SELECT, INSERT, DELETE on pulse.pulse_logs to the TLS-required runtime account (e.g. pulse_worker@<host>),
-- update Hyperdrive origin to database `pulse`, verify reads, then drop the empty `keepalive` database and old user.
