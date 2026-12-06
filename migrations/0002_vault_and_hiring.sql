CREATE TABLE `document_audit_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`document_id` text NOT NULL,
	`action` text NOT NULL,
	`actor_user_id` text NOT NULL,
	`actor_name` text NOT NULL,
	`actor_role` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_doc_audit_org_doc` ON `document_audit_logs` (`organization_id`,`document_id`);--> statement-breakpoint
CREATE INDEX `idx_doc_audit_org_created` ON `document_audit_logs` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `documents` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`category` text NOT NULL,
	`file_name` text NOT NULL,
	`mime_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`r2_key` text NOT NULL,
	`is_encrypted` integer DEFAULT false NOT NULL,
	`uploaded_by_user_id` text NOT NULL,
	`uploaded_by_name` text NOT NULL,
	`notes` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_documents_org_entity` ON `documents` (`organization_id`,`entity_type`,`entity_id`);--> statement-breakpoint
CREATE INDEX `idx_documents_org_cat` ON `documents` (`organization_id`,`category`);--> statement-breakpoint
CREATE TABLE `job_applications` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`full_legal_name` text NOT NULL,
	`preferred_name` text,
	`phone` text NOT NULL,
	`email` text NOT NULL,
	`address` text NOT NULL,
	`positions_json` text NOT NULL,
	`employment_type` text DEFAULT 'full_time' NOT NULL,
	`earliest_start_date` text NOT NULL,
	`preferred_weekly_hours` integer,
	`availability_json` text NOT NULL,
	`preferred_shifts_json` text NOT NULL,
	`authorized_to_work_us` integer DEFAULT true NOT NULL,
	`highest_education` text NOT NULL,
	`school_or_program` text,
	`credentials_json` text NOT NULL,
	`has_opr_profile` integer DEFAULT false NOT NULL,
	`cpr_expires_at` text,
	`work_experience_json` text NOT NULL,
	`skills_strengths` text,
	`references_json` text NOT NULL,
	`certified_at` text NOT NULL,
	`status` text DEFAULT 'new' NOT NULL,
	`interview_date` text,
	`admin_notes` text,
	`hired_employee_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`hired_employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_job_apps_org_status` ON `job_applications` (`organization_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_job_apps_org_created` ON `job_applications` (`organization_id`,`created_at`);