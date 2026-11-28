CREATE TABLE `oidc_identities` (
	`id` varchar(43) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`issuer` longtext NOT NULL,
	`subject` varchar(255) NOT NULL,
	`created_at` varchar(40) NOT NULL,
	CONSTRAINT `oidc_identities_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `oidc_identity_user_idx` ON `oidc_identities` (`user_id`);
--> statement-breakpoint
ALTER TABLE `oidc_identities` ADD CONSTRAINT `oidc_identity_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE `oidc_transactions` (
	`state_hash` varchar(43) NOT NULL,
	`binding_hash` varchar(43) NOT NULL,
	`nonce` varchar(43) NOT NULL,
	`verifier` varchar(43) NOT NULL,
	`return_to` longtext NOT NULL,
	`expires_at` bigint NOT NULL,
	CONSTRAINT `oidc_transactions_state_hash` PRIMARY KEY(`state_hash`)
);
--> statement-breakpoint
CREATE INDEX `oidc_transaction_expiry_idx` ON `oidc_transactions` (`expires_at`);
