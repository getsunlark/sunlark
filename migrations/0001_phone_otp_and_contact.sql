ALTER TABLE `families` ADD `cell_phone` text;--> statement-breakpoint
ALTER TABLE `families` ADD `sms_opt_in` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `families` ADD `contact_confirmed_at` text;--> statement-breakpoint
ALTER TABLE `user` ADD `phone_number` text;--> statement-breakpoint
ALTER TABLE `user` ADD `phone_number_verified` integer DEFAULT false;--> statement-breakpoint
CREATE UNIQUE INDEX `user_phone_number_unique` ON `user` (`phone_number`);