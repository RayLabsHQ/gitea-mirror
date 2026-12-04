CREATE TABLE `watched_users` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`config_id` text NOT NULL,
	`login` text NOT NULL,
	`normalized_login` text NOT NULL,
	`source_account_id` text,
	`avatar_url` text DEFAULT '' NOT NULL,
	`profile_url` text DEFAULT '' NOT NULL,
	`source_id` text,
	`enabled` integer DEFAULT true NOT NULL,
	`discovery_interval` text,
	`last_discovered_at` integer,
	`error_message` text,
	`repository_count` integer DEFAULT 0 NOT NULL,
	`mirrored_repository_count` integer DEFAULT 0 NOT NULL,
	`destination_org` text,
	`mirror_overrides` text,
	`auto_mirror` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`config_id`) REFERENCES `configs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_watched_users_user_id` ON `watched_users` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_watched_users_enabled` ON `watched_users` (`enabled`);--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_watched_users_user_normalized_login` ON `watched_users` (`user_id`,`normalized_login`);--> statement-breakpoint
ALTER TABLE `repositories` ADD `source_repo_id` text;--> statement-breakpoint
ALTER TABLE `repositories` ADD `watched_user_id` text;--> statement-breakpoint
CREATE INDEX `idx_repositories_source_repo_id` ON `repositories` (`user_id`,`source_repo_id`);--> statement-breakpoint
CREATE INDEX `idx_repositories_watched_user_id` ON `repositories` (`watched_user_id`);