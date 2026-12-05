CREATE TABLE IF NOT EXISTS `reply_feedback` (
  `id` varchar(64) NOT NULL,
  `user_id` varchar(191) NOT NULL,
  `workspace_id` varchar(191) NOT NULL,
  `source` varchar(16) NOT NULL,
  `session_id` varchar(191) NOT NULL,
  `reply_id` varchar(191) NOT NULL,
  `vote` varchar(8) NOT NULL,
  `reason` varchar(24),
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  CONSTRAINT `reply_feedback_pk` PRIMARY KEY (`id`),
  CONSTRAINT `reply_feedback_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  INDEX `reply_feedback_session_user_idx` (`source`, `workspace_id`, `session_id`, `user_id`),
  INDEX `reply_feedback_analysis_idx` (`source`, `vote`, `reason`, `updated_at`)
);
