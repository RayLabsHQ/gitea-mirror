ALTER TABLE `repositories` ADD `source_repo_id` text;--> statement-breakpoint
CREATE INDEX `idx_repositories_source_repo_id` ON `repositories` (`user_id`,`source_repo_id`);