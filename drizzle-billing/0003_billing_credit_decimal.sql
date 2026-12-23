-- Dedicated billing instances were initialized with bigint credit columns in 0000_init.sql.
-- The runtime code (credits.ts CREDIT_SCALE = 10) and the shared-schema migration
-- drizzle/0012_billing_credit_decimal.sql both expect decimal(14,1). Without this
-- migration a computed 3.1 credit is rounded by MySQL to 3, and 0.1 becomes 0.
ALTER TABLE `billing_accounts` MODIFY COLUMN `balance_credits` decimal(14,1) NOT NULL DEFAULT '0';--> statement-breakpoint
ALTER TABLE `billing_accounts` MODIFY COLUMN `reserved_credits` decimal(14,1) NOT NULL DEFAULT '0';--> statement-breakpoint
ALTER TABLE `billing_ledger` MODIFY COLUMN `delta_credits` decimal(14,1) NOT NULL;--> statement-breakpoint
ALTER TABLE `billing_ledger` MODIFY COLUMN `balance_credits` decimal(14,1) NOT NULL;--> statement-breakpoint
ALTER TABLE `billing_period_grants` MODIFY COLUMN `credits` decimal(14,1) NOT NULL;--> statement-breakpoint
ALTER TABLE `billing_reservations` MODIFY COLUMN `credits` decimal(14,1) NOT NULL;