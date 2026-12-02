CREATE TABLE `billing_accounts` (
	`user_id` varchar(191) NOT NULL,
	`balance_credits` bigint NOT NULL DEFAULT 0,
	`reserved_credits` bigint NOT NULL DEFAULT 0,
	`updated_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	CONSTRAINT `billing_accounts_user_id` PRIMARY KEY(`user_id`)
);
--> statement-breakpoint
CREATE TABLE `billing_ledger` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`idempotency_key` varchar(191) NOT NULL,
	`kind` varchar(40) NOT NULL,
	`delta_credits` bigint NOT NULL,
	`balance_credits` bigint NOT NULL,
	`tokens` bigint,
	`actor_user_id` varchar(191),
	`reason` longtext,
	`created_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	CONSTRAINT `billing_ledger_id` PRIMARY KEY(`id`),
	CONSTRAINT `billing_ledger_user_key_idx` UNIQUE(`user_id`,`idempotency_key`)
);
--> statement-breakpoint
CREATE TABLE `billing_period_grants` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`period_id` varchar(7) NOT NULL,
	`grant_type` varchar(40) NOT NULL,
	`credits` bigint NOT NULL,
	`created_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	CONSTRAINT `billing_period_grants_id` PRIMARY KEY(`id`),
	CONSTRAINT `billing_period_grants_unique_idx` UNIQUE(`user_id`,`period_id`,`grant_type`)
);
--> statement-breakpoint
CREATE TABLE `billing_reservations` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`credits` bigint NOT NULL,
	`status` varchar(24) NOT NULL,
	`tokens` bigint,
	`created_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	`updated_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	CONSTRAINT `billing_reservations_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `user_access_keys` (
	`user_id` varchar(191) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`prefix` varchar(20) NOT NULL,
	`revoked_at` varchar(40),
	`created_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	CONSTRAINT `user_access_keys_user_id` PRIMARY KEY(`user_id`),
	CONSTRAINT `user_access_keys_hash_idx` UNIQUE(`token_hash`)
);
--> statement-breakpoint
ALTER TABLE `billing_accounts` ADD CONSTRAINT `billing_accounts_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `billing_ledger` ADD CONSTRAINT `billing_ledger_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `billing_ledger` ADD CONSTRAINT `billing_ledger_actor_user_id_users_id_fk` FOREIGN KEY (`actor_user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `billing_period_grants` ADD CONSTRAINT `billing_period_grants_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `billing_reservations` ADD CONSTRAINT `billing_reservations_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_access_keys` ADD CONSTRAINT `user_access_keys_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `billing_ledger_user_created_idx` ON `billing_ledger` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `billing_reservations_user_idx` ON `billing_reservations` (`user_id`);