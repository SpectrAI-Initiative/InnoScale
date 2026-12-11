-- An administrator's suspension of a billing account (A7): nothing may be consumed while it is set,
-- whatever the balance. Same columns as drizzle/0011 for installations without a dedicated billing database.
-- `migrate-billing-instance.mjs --init` re-runs every file: it skips a column that is already there.
ALTER TABLE `billing_accounts` ADD `suspended_at` varchar(40);
ALTER TABLE `billing_accounts` ADD `suspended_reason` varchar(200);
