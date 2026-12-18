CREATE TABLE `auto_download_blocks` (
	`song_id` text PRIMARY KEY NOT NULL,
	`blocked_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `song_sizes` (
	`song_id` text PRIMARY KEY NOT NULL,
	`audio_bytes` integer NOT NULL,
	`art_bytes` integer NOT NULL
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_auto_download_settings` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`tier` text DEFAULT 'off' NOT NULL,
	`mix_weeks` integer DEFAULT 0 NOT NULL,
	`mix_unheard_only` integer DEFAULT false NOT NULL,
	`subscriptions` integer DEFAULT false NOT NULL,
	`playlist_ids` text DEFAULT '[]' NOT NULL,
	`free_floor_bytes` integer DEFAULT 5368709120 NOT NULL
);
--> statement-breakpoint
-- Hand-edited (ShuffullApp#226): the rules were one row per account and are now one row per device. Keep the rules of
-- the account signed in last (the furthest-out token, as getActiveLocalSessionData picks it), else the newest row. No
-- row records when it was changed, so "signed in last" stands in for "changed last".
INSERT INTO `__new_auto_download_settings`("id", "tier", "mix_weeks", "mix_unheard_only", "subscriptions", "playlist_ids", "free_floor_bytes") SELECT 1, "tier", "mix_weeks", "mix_unheard_only", "subscriptions", "playlist_ids", "free_floor_bytes" FROM `auto_download_settings` ORDER BY ("user_id" = (SELECT "user_id" FROM `local_session_data` ORDER BY "expiration" DESC LIMIT 1)) DESC, rowid DESC LIMIT 1;--> statement-breakpoint
DROP TABLE `auto_download_settings`;--> statement-breakpoint
ALTER TABLE `__new_auto_download_settings` RENAME TO `auto_download_settings`;--> statement-breakpoint
PRAGMA foreign_keys=ON;