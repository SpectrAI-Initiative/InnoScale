-- IF NOT EXISTS: databases that ran this branch before the renumbering (as 0010) already have the table.
CREATE TABLE IF NOT EXISTS `telemetry_session_cursors` (
	`id` varchar(191) NOT NULL,
	`product_session_id` varchar(191) NOT NULL,
	`opencode_session_id` varchar(191) NOT NULL,
	`workspace_id` varchar(191) NOT NULL,
	`owner_user_id` varchar(191) NOT NULL,
	`sandbox_id` varchar(191) NOT NULL,
	`last_seq` bigint NOT NULL DEFAULT 0,
	`state_json` longtext NOT NULL,
	`last_synced_at` varchar(40) NOT NULL,
	`created_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	`updated_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	CONSTRAINT `telemetry_session_cursors_id` PRIMARY KEY(`id`),
	CONSTRAINT `telemetry_cursors_session_uq` UNIQUE(`product_session_id`,`opencode_session_id`),
	KEY `telemetry_cursors_updated_idx` (`updated_at`)
);
