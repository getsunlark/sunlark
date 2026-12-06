CREATE TABLE `account` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `attendance_agreements` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`child_id` text NOT NULL,
	`agreement_type` text DEFAULT 'initial' NOT NULL,
	`effective_date` text NOT NULL,
	`end_date` text,
	`weekly_scheduled_hours` integer DEFAULT 40 NOT NULL,
	`schedule_json` text NOT NULL,
	`parent_signed_name` text,
	`parent_signed_at` text,
	`admin_signed_name` text,
	`admin_signed_at` text,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`child_id`) REFERENCES `children`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_agreements_org_child` ON `attendance_agreements` (`organization_id`,`child_id`);--> statement-breakpoint
CREATE TABLE `attendance_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`child_id` text NOT NULL,
	`service_date` text NOT NULL,
	`check_in_at` text,
	`check_out_at` text,
	`drop_off_by` text,
	`pick_up_by` text,
	`source` text DEFAULT 'kiosk' NOT NULL,
	`scheduled_latest_pickup` text,
	`late_minutes` integer DEFAULT 0 NOT NULL,
	`late_fee_applied` integer DEFAULT false NOT NULL,
	`late_60_min_strike` integer DEFAULT false NOT NULL,
	`absent_type` text,
	`notes` text,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`child_id`) REFERENCES `children`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_att_org_date` ON `attendance_logs` (`organization_id`,`service_date`);--> statement-breakpoint
CREATE INDEX `idx_att_org_child` ON `attendance_logs` (`organization_id`,`child_id`);--> statement-breakpoint
CREATE TABLE `authorized_pickups` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`child_id` text NOT NULL,
	`full_name` text NOT NULL,
	`relationship` text NOT NULL,
	`phone` text NOT NULL,
	`is_emergency_contact` integer DEFAULT false NOT NULL,
	`is_restricted` integer DEFAULT false NOT NULL,
	`notes` text,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`child_id`) REFERENCES `children`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_pickups_org_child` ON `authorized_pickups` (`organization_id`,`child_id`);--> statement-breakpoint
CREATE TABLE `child_communications` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`child_id` text NOT NULL,
	`channel` text DEFAULT 'note' NOT NULL,
	`direction` text DEFAULT 'internal' NOT NULL,
	`body` text NOT NULL,
	`author_name` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`child_id`) REFERENCES `children`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_comm_org_child` ON `child_communications` (`organization_id`,`child_id`);--> statement-breakpoint
CREATE TABLE `child_incident_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`child_id` text NOT NULL,
	`incident_date` text NOT NULL,
	`incident_type` text NOT NULL,
	`description` text NOT NULL,
	`action_taken` text NOT NULL,
	`parent_notified_at` text,
	`reported_by` text NOT NULL,
	`dcy_report_required` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`child_id`) REFERENCES `children`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_incidents_org` ON `child_incident_logs` (`organization_id`);--> statement-breakpoint
CREATE TABLE `children` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`family_id` text NOT NULL,
	`full_legal_name` text NOT NULL,
	`preferred_name` text,
	`dob` text NOT NULL,
	`age_group` text NOT NULL,
	`classroom` text NOT NULL,
	`start_date` text NOT NULL,
	`kinder_connect_id` text,
	`allergies` text,
	`chronic_conditions` text,
	`has_health_plan` integer DEFAULT false NOT NULL,
	`immunization_status` text DEFAULT 'pending_30d' NOT NULL,
	`immunization_due_date` text,
	`emergency_transport_authorized` integer DEFAULT true NOT NULL,
	`evening_care_needed` integer DEFAULT false NOT NULL,
	`annual_review_date` text,
	`late_60_min_strikes` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`family_id`) REFERENCES `families`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_children_org` ON `children` (`organization_id`);--> statement-breakpoint
CREATE INDEX `idx_children_family` ON `children` (`family_id`);--> statement-breakpoint
CREATE TABLE `employee_time_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`employee_id` text NOT NULL,
	`shift_date` text NOT NULL,
	`clock_in_at` text NOT NULL,
	`clock_out_at` text,
	`classroom` text NOT NULL,
	`handoff_notes` text,
	`total_minutes` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_time_org_date` ON `employee_time_logs` (`organization_id`,`shift_date`);--> statement-breakpoint
CREATE TABLE `employees` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`linked_user_id` text,
	`full_name` text NOT NULL,
	`role` text NOT NULL,
	`assigned_classroom` text NOT NULL,
	`phone` text NOT NULL,
	`email` text,
	`hourly_rate_cents` integer DEFAULT 1800 NOT NULL,
	`kiosk_pin` text NOT NULL,
	`opr_id` text,
	`dcy_preliminary_approved` integer DEFAULT false NOT NULL,
	`dcy_eligible_alone` integer DEFAULT false NOT NULL,
	`bci_fbi_status` text DEFAULT 'pending' NOT NULL,
	`bci_fbi_date` text,
	`tb_verified` integer DEFAULT false NOT NULL,
	`mmr_tdap_verified` integer DEFAULT false NOT NULL,
	`cpr_expires_at` text,
	`eprp_reviewed_at` text,
	`handbook_signed_at` text,
	`status` text DEFAULT 'onboarding' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`linked_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_employees_org` ON `employees` (`organization_id`);--> statement-breakpoint
CREATE TABLE `families` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`linked_user_id` text,
	`primary_guardian_name` text NOT NULL,
	`primary_relationship` text DEFAULT 'Mother' NOT NULL,
	`primary_phone` text NOT NULL,
	`primary_email` text,
	`secondary_guardian_name` text,
	`secondary_phone` text,
	`address` text,
	`payment_source` text DEFAULT 'private_pay' NOT NULL,
	`billing_frequency` text DEFAULT 'weekly' NOT NULL,
	`pfcc_case_number` text,
	`pfcc_weekly_copay_cents` integer DEFAULT 0 NOT NULL,
	`kiosk_pin` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`linked_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_families_org` ON `families` (`organization_id`);--> statement-breakpoint
CREATE TABLE `invitation` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`email` text NOT NULL,
	`role` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`inviter_id` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`inviter_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `invoice_items` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`invoice_id` text NOT NULL,
	`child_id` text,
	`description` text NOT NULL,
	`quantity` integer DEFAULT 1 NOT NULL,
	`unit_price_cents` integer NOT NULL,
	`amount_cents` integer NOT NULL,
	`account_code` text DEFAULT '4000' NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`invoice_id`) REFERENCES `invoices`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`child_id`) REFERENCES `children`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `invoices` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`invoice_number` text NOT NULL,
	`family_id` text NOT NULL,
	`period_start` text NOT NULL,
	`period_end` text NOT NULL,
	`due_date` text NOT NULL,
	`billing_type` text NOT NULL,
	`subtotal_cents` integer DEFAULT 0 NOT NULL,
	`fees_cents` integer DEFAULT 0 NOT NULL,
	`credits_cents` integer DEFAULT 0 NOT NULL,
	`total_cents` integer DEFAULT 0 NOT NULL,
	`paid_cents` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`notes` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`family_id`) REFERENCES `families`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_invoices_org_num` ON `invoices` (`organization_id`,`invoice_number`);--> statement-breakpoint
CREATE INDEX `idx_invoices_org_fam` ON `invoices` (`organization_id`,`family_id`);--> statement-breakpoint
CREATE TABLE `journal_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`entry_date` text NOT NULL,
	`memo` text NOT NULL,
	`source_type` text NOT NULL,
	`source_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_je_org_date` ON `journal_entries` (`organization_id`,`entry_date`);--> statement-breakpoint
CREATE TABLE `journal_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`account_code` text NOT NULL,
	`debit_cents` integer DEFAULT 0 NOT NULL,
	`credit_cents` integer DEFAULT 0 NOT NULL,
	`description` text,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `journal_entries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_jl_org_entry` ON `journal_lines` (`organization_id`,`entry_id`);--> statement-breakpoint
CREATE TABLE `kiosk_devices` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`device_name` text NOT NULL,
	`pairing_code_hash` text,
	`pairing_expires_at` text,
	`token_hash` text,
	`paired_at` text,
	`last_seen_at` text,
	`is_revoked` integer DEFAULT false NOT NULL,
	`created_by_user_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_kiosk_org` ON `kiosk_devices` (`organization_id`);--> statement-breakpoint
CREATE TABLE `ledger_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`normal_balance` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_ledger_org_code` ON `ledger_accounts` (`organization_id`,`code`);--> statement-breakpoint
CREATE TABLE `member` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_member_org_user` ON `member` (`organization_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `organization` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`logo` text,
	`created_at` integer NOT NULL,
	`metadata` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `organization_slug_unique` ON `organization` (`slug`);--> statement-breakpoint
CREATE TABLE `payments` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`receipt_number` text NOT NULL,
	`invoice_id` text NOT NULL,
	`family_id` text NOT NULL,
	`amount_cents` integer NOT NULL,
	`payment_method` text NOT NULL,
	`reference_number` text,
	`received_by` text NOT NULL,
	`paid_at` text NOT NULL,
	`notes` text,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`invoice_id`) REFERENCES `invoices`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`family_id`) REFERENCES `families`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_payments_org_rcp` ON `payments` (`organization_id`,`receipt_number`);--> statement-breakpoint
CREATE TABLE `session` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	`active_organization_id` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_token_unique` ON `session` (`token`);--> statement-breakpoint
CREATE TABLE `staff_compliance_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`employee_id` text NOT NULL,
	`category` text NOT NULL,
	`status` text DEFAULT 'verified' NOT NULL,
	`effective_date` text NOT NULL,
	`expires_at` text,
	`verified_by` text NOT NULL,
	`notes` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_compliance_org_emp` ON `staff_compliance_logs` (`organization_id`,`employee_id`);--> statement-breakpoint
CREATE TABLE `tenant_settings` (
	`organization_id` text PRIMARY KEY NOT NULL,
	`legal_name` text NOT NULL,
	`tagline` text DEFAULT 'Licensed Childcare Operations' NOT NULL,
	`license_number` text DEFAULT '' NOT NULL,
	`licensed_capacity` integer DEFAULT 49 NOT NULL,
	`state_code` text DEFAULT 'OH' NOT NULL,
	`address` text DEFAULT '' NOT NULL,
	`phone` text DEFAULT '' NOT NULL,
	`email` text DEFAULT '' NOT NULL,
	`administrator_name` text DEFAULT '' NOT NULL,
	`owner_name` text DEFAULT '' NOT NULL,
	`operating_hours` text DEFAULT 'Monday–Saturday, 6:00 a.m.–12:00 midnight' NOT NULL,
	`primary_color` text DEFAULT '#0F4C5C' NOT NULL,
	`secondary_color` text DEFAULT '#692b85' NOT NULL,
	`accent_color` text DEFAULT '#f5c543' NOT NULL,
	`logo_url` text DEFAULT '' NOT NULL,
	`infant_weekly_cents` integer DEFAULT 42500 NOT NULL,
	`toddler_weekly_cents` integer DEFAULT 37500 NOT NULL,
	`preschool_weekly_cents` integer DEFAULT 32500 NOT NULL,
	`school_age_weekly_cents` integer DEFAULT 27500 NOT NULL,
	`infant_hourly_cents` integer DEFAULT 1600 NOT NULL,
	`toddler_hourly_cents` integer DEFAULT 1600 NOT NULL,
	`preschool_hourly_cents` integer DEFAULT 1300 NOT NULL,
	`school_age_hourly_cents` integer DEFAULT 1100 NOT NULL,
	`late_pickup_fee_cents` integer DEFAULT 5000 NOT NULL,
	`late_payment_fee_cents` integer DEFAULT 5000 NOT NULL,
	`nsf_fee_cents` integer DEFAULT 5000 NOT NULL,
	`late_strike_minutes` integer DEFAULT 60 NOT NULL,
	`kinder_bridge_provider_id` text,
	`kinder_bridge_enabled` integer DEFAULT false NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `user` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_email_unique` ON `user` (`email`);--> statement-breakpoint
CREATE TABLE `verification` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer,
	`updated_at` integer
);
