ALTER TABLE `billing_accounts` ADD `suspended_at` varchar(40);--> statement-breakpoint
ALTER TABLE `billing_accounts` ADD `suspended_reason` varchar(200);