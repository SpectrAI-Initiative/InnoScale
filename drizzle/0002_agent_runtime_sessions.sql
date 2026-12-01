CREATE TABLE `agent_runtime_sessions` (
	`id` varchar(191) NOT NULL,
	`product_session_key` varchar(191) NOT NULL,
	`workspace_id` varchar(191) NOT NULL,
	`owner_user_id` varchar(191) NOT NULL,
	`runtime` varchar(32) NOT NULL,
	`opencode_session_id` varchar(191) NOT NULL,
	`runtime_id` varchar(191) NOT NULL,
	`runtime_pin` varchar(64) NOT NULL,
	`turn_count` int NOT NULL DEFAULT 0,
	`last_event_seq` varchar(64) NOT NULL DEFAULT '0',
	`state` varchar(32) NOT NULL,
	`created_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	`updated_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	CONSTRAINT `agent_runtime_sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `agent_runtime_sessions_key_uq` UNIQUE(`workspace_id`,`owner_user_id`,`product_session_key`)
);
--> statement-breakpoint
CREATE INDEX `agent_runtime_sessions_session_idx` ON `agent_runtime_sessions` (`opencode_session_id`);
