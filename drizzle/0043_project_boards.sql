CREATE TABLE `project_boards` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`source_id` text NOT NULL,
	`board_id` text NOT NULL,
	`owner_login` text NOT NULL,
	`owner_kind` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`destination` text NOT NULL,
	`project_id` integer,
	`source_updated_at` text,
	`closed` integer DEFAULT false NOT NULL,
	`state` text,
	`synced_at` integer,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_project_boards_user_board` ON `project_boards` (`user_id`,`board_id`);