ALTER TABLE `billing_reservations` ADD `agent_run_id` varchar(191);--> statement-breakpoint
ALTER TABLE `billing_reservations` ADD `agent_workspace_id` varchar(191);--> statement-breakpoint
ALTER TABLE `billing_reservations` ADD `agent_session_id` varchar(191);--> statement-breakpoint
CREATE INDEX `billing_reservations_agent_run_idx` ON `billing_reservations` (`user_id`,`agent_workspace_id`,`agent_session_id`,`agent_run_id`);