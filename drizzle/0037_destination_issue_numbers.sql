CREATE TABLE `destination_issue_numbers` (
	`repository_id` text NOT NULL,
	`kind` text NOT NULL,
	`source_number` integer NOT NULL,
	`destination_number` integer NOT NULL,
	`incomplete` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`repository_id`, `kind`, `source_number`),
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade
);
