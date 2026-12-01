PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_rooms` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text DEFAULT 'event' NOT NULL,
	`owner_user_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`empty_at` integer,
	`closed_at` integer,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "rooms_kind_ck" CHECK("__new_rooms"."kind" in ('main','event'))
);
--> statement-breakpoint
INSERT INTO `__new_rooms`("id", "name", "owner_user_id", "created_at", "updated_at", "closed_at") SELECT "id", "name", "owner_user_id", "created_at", "updated_at", "closed_at" FROM `rooms`;--> statement-breakpoint
DROP TABLE `rooms`;--> statement-breakpoint
ALTER TABLE `__new_rooms` RENAME TO `rooms`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `rooms_closed_at_ix` ON `rooms` (`closed_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `rooms_main_uq` ON `rooms` (`kind`) WHERE "kind" = 'main';--> statement-breakpoint
UPDATE `rooms` SET `empty_at` = (SELECT max(`last_seen_at`) FROM `room_members` WHERE `room_members`.`room_id` = `rooms`.`id`) WHERE `closed_at` IS NULL AND `kind` = 'event' AND `empty_at` IS NULL;