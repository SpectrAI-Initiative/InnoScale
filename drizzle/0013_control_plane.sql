ALTER TABLE `sandbox_instances` ADD `control_plane` varchar(32) NOT NULL DEFAULT 'prod';
--> statement-breakpoint
ALTER TABLE `sandbox_instances` ADD INDEX `sandbox_instances_session_plane_status_idx` (`session_id`,`control_plane`,`status`);
--> statement-breakpoint
ALTER TABLE `agent_runtime_sessions` ADD `control_plane` varchar(32) NOT NULL DEFAULT 'prod';
--> statement-breakpoint
ALTER TABLE `agent_runtime_sessions` DROP INDEX `agent_runtime_sessions_product_uq`;
--> statement-breakpoint
ALTER TABLE `agent_runtime_sessions` ADD CONSTRAINT `agent_runtime_sessions_product_plane_uq` UNIQUE(`product_session_id`,`control_plane`);
