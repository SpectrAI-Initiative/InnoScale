CREATE TABLE IF NOT EXISTS `agent_session_workspaces` (
	`owner_user_id` varchar(191) NOT NULL,
	`workspace_id` varchar(191) NOT NULL,
	`active_session_id` varchar(191) NOT NULL DEFAULT '',
	`cos_imported` boolean NOT NULL DEFAULT false,
	`created_at` varchar(40) NOT NULL,
	`updated_at` varchar(40) NOT NULL,
	CONSTRAINT `agent_session_workspaces_pk` PRIMARY KEY(`owner_user_id`,`workspace_id`),
	INDEX `agent_session_workspaces_ws_idx` (`workspace_id`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `agent_sessions` (
	`owner_user_id` varchar(191) NOT NULL,
	`workspace_id` varchar(191) NOT NULL,
	`id` varchar(191) NOT NULL,
	`name` varchar(255) NOT NULL,
	`message_count` int NOT NULL DEFAULT 0,
	`has_cos_body` boolean NOT NULL DEFAULT false,
	`sort_order` int NOT NULL DEFAULT 0,
	`created_at` varchar(40) NOT NULL,
	`updated_at` varchar(40) NOT NULL,
	CONSTRAINT `agent_sessions_pk` PRIMARY KEY(`owner_user_id`,`workspace_id`,`id`),
	INDEX `agent_sessions_owner_ws_order_idx` (`owner_user_id`,`workspace_id`,`sort_order`,`created_at`),
	INDEX `agent_sessions_owner_id_idx` (`owner_user_id`,`id`),
	INDEX `agent_sessions_ws_idx` (`workspace_id`)
);
