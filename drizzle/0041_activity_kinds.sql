ALTER TABLE `mirror_jobs` ADD `kind` text;--> statement-breakpoint
ALTER TABLE `mirror_jobs` ADD `trigger` text;--> statement-breakpoint
-- Entries written before this have no kind. Their messages are fixed texts, so it can be read from them.
UPDATE `mirror_jobs` SET `kind` = CASE
  WHEN `job_type` = 'restore' THEN 'restore'
  WHEN `message` LIKE 'Auto-imported %' OR `message` LIKE '% fetched successfully' OR `message` LIKE 'Nothing imported for %' THEN 'import'
  WHEN `message` LIKE 'Snapshot %' OR `message` LIKE 'Safety snapshot %' THEN 'snapshot'
  WHEN `message` LIKE 'Sync blocked for %' OR `message` LIKE 'Force-push alert dismissed %' THEN 'force-push'
  WHEN `message` LIKE 'Moved %' OR `message` LIKE 'Recorded % as the mirror of %' OR `message` LIKE 'Asked the destination to transfer %' OR `message` LIKE 'Switched the mirror of %' OR `message` LIKE 'Reconciled the database %' THEN 'move'
  WHEN `message` LIKE '% on the source' OR `message` LIKE 'Made the mirror private%' OR `message` LIKE 'Could not make the mirror private%' THEN 'source-change'
  WHEN `message` LIKE '% Gitea organization: %' THEN 'organization'
  WHEN `message` LIKE 'Reset stuck %' OR `message` LIKE 'Stopped pending mirrors%' THEN 'reset'
  WHEN `message` LIKE 'Started retry operation %' THEN 'retry'
  WHEN `message` LIKE 'Synced % for repository: %' THEN 'sync-no-push'
  WHEN `job_type` = 'sync' OR `message` LIKE 'Sync %' OR `message` LIKE 'Failed to sync %' OR `message` LIKE 'Cannot sync %' OR `message` LIKE 'Gitea has not run the requested sync %' OR `message` LIKE 'The wiki of %' OR `message` LIKE 'All releases removed %' THEN 'sync'
  WHEN `job_type` = 'mirror' AND (`message` LIKE '%mirror%') THEN 'mirror'
  ELSE NULL
END;--> statement-breakpoint
UPDATE `mirror_jobs` SET `trigger` = 'schedule' WHERE `total_items` IS NOT NULL AND (`message` LIKE 'Scheduled %' OR `message` LIKE 'First mirror %');--> statement-breakpoint
CREATE INDEX `idx_mirror_jobs_user_rows` ON `mirror_jobs` (`user_id`,`timestamp`) WHERE "batch_id" IS NULL OR "status" = 'pending-approval';
