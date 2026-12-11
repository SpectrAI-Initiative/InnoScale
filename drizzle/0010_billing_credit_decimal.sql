ALTER TABLE `billing_accounts` MODIFY COLUMN `balance_credits` decimal(14,1) NOT NULL DEFAULT '0';--> statement-breakpoint
ALTER TABLE `billing_accounts` MODIFY COLUMN `reserved_credits` decimal(14,1) NOT NULL DEFAULT '0';--> statement-breakpoint
ALTER TABLE `billing_ledger` MODIFY COLUMN `delta_credits` decimal(14,1) NOT NULL;--> statement-breakpoint
ALTER TABLE `billing_ledger` MODIFY COLUMN `balance_credits` decimal(14,1) NOT NULL;--> statement-breakpoint
ALTER TABLE `billing_period_grants` MODIFY COLUMN `credits` decimal(14,1) NOT NULL;--> statement-breakpoint
ALTER TABLE `billing_reservations` MODIFY COLUMN `credits` decimal(14,1) NOT NULL;
