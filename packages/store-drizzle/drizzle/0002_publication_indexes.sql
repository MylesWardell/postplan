CREATE INDEX `draft_versions_object_key_idx` ON `draft_versions` (`object_key`);--> statement-breakpoint
CREATE INDEX `drafts_expires_at_idx` ON `drafts` (`expires_at`);