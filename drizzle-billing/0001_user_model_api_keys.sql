-- Per-user TokenHub (maas) model API keys. Independent from InnoScale isk_ access keys.
-- Quota: TokenHub defaults to 200 API keys per main account per region (工单可扩).
CREATE TABLE IF NOT EXISTS `user_model_api_keys` (
	`user_id` varchar(191) NOT NULL,
	`provider` varchar(40) NOT NULL DEFAULT 'tokenhub',
	`api_key_id` varchar(128) NOT NULL,
	`encrypted_secret` longtext NOT NULL,
	`prefix` varchar(24) NOT NULL,
	`region` varchar(32) NOT NULL,
	`status` varchar(24) NOT NULL DEFAULT 'enable',
	`created_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	`updated_at` varchar(40) NOT NULL DEFAULT (DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')),
	CONSTRAINT `user_model_api_keys_user_id` PRIMARY KEY(`user_id`),
	CONSTRAINT `user_model_api_keys_api_key_id_idx` UNIQUE(`api_key_id`),
	FOREIGN KEY (`user_id`) REFERENCES `billing_subjects`(`business_user_id`)
);
