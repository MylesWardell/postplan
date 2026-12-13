CREATE TABLE `pending_uploads` (
	`object_key` text PRIMARY KEY NOT NULL,
	`lease_until` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `drafts` ADD `document_title` text;--> statement-breakpoint
ALTER TABLE `drafts` ADD `title_overridden` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `drafts` ADD `expires_at` integer;