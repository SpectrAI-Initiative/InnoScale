-- Idempotent on purpose. This migration first shipped with a journal timestamp older
-- than 0007's, so databases migrated past 0007 before it existed (prod, pre) skipped it
-- for good. It is now stamped (and listed) after 0009 and before 0010, so those databases
-- apply it, and IF NOT EXISTS keeps it harmless where the tables already exist.
CREATE TABLE IF NOT EXISTS `sandbox_events` (
	`id` varchar(191) NOT NULL,
	`instance_id` varchar(191),
	`user_id` varchar(191),
	`session_id` varchar(191),
	`type` varchar(64) NOT NULL,
	`core_seconds` bigint,
	`detail` longtext,
	`created_at` varchar(40) NOT NULL,
	CONSTRAINT `sandbox_events_id` PRIMARY KEY(`id`),
	INDEX `sandbox_events_instance_idx` (`instance_id`),
	INDEX `sandbox_events_user_created_idx` (`user_id`,`created_at`),
	INDEX `sandbox_events_created_idx` (`created_at`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `sandbox_instances` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`workspace_id` varchar(191) NOT NULL,
	`session_id` varchar(191) NOT NULL,
	`provider` varchar(32) NOT NULL,
	`provider_ref` varchar(191),
	`tier` varchar(32) NOT NULL,
	`cpu` int NOT NULL,
	`memory_mib` int NOT NULL,
	`disk_gib` int NOT NULL,
	`runtime_pin` varchar(128),
	`endpoint` varchar(512),
	`status` varchar(32) NOT NULL,
	`status_detail` longtext,
	`last_checkpoint_id` varchar(191),
	`last_checkpoint_at` varchar(40),
	`last_active_at` varchar(40) NOT NULL,
	`created_at` varchar(40) NOT NULL,
	`updated_at` varchar(40) NOT NULL,
	`ready_at` varchar(40),
	`released_at` varchar(40),
	`release_reason` varchar(32),
	CONSTRAINT `sandbox_instances_id` PRIMARY KEY(`id`),
	INDEX `sandbox_instances_user_status_idx` (`user_id`,`status`),
	INDEX `sandbox_instances_session_status_idx` (`session_id`,`status`),
	INDEX `sandbox_instances_status_active_idx` (`status`,`last_active_at`)
);
