CREATE TABLE `agent_runtime_sessions` (
	`id` varchar(191) NOT NULL,
	`product_session_id` varchar(191) NOT NULL,
	`workspace_id` varchar(191) NOT NULL,
	`owner_user_id` varchar(191) NOT NULL,
	`runtime` varchar(32) NOT NULL,
	`directory` varchar(768) NOT NULL,
	`sandbox_id` varchar(191) NOT NULL,
	`opencode_session_id` varchar(191),
	`opencode_session_ids` longtext NOT NULL DEFAULT ('[]'),
	`runtime_pin` varchar(64) NOT NULL,
	`l2_checkpoint_key` varchar(1024),
	`state` varchar(32) NOT NULL,
	`created_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	`updated_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	CONSTRAINT `agent_runtime_sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `agent_runtime_sessions_product_uq` UNIQUE(`product_session_id`)
);
