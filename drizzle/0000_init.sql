CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`actor_id` text,
	`action` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`metadata_json` text,
	`ip` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `audit_log_entity_type_entity_id_idx` ON `audit_log` (`entity_type`,`entity_id`);--> statement-breakpoint
CREATE TABLE `categories` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name_fr` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `categories_slug_unique` ON `categories` (`slug`);--> statement-breakpoint
CREATE TABLE `disputes` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`opened_by` text NOT NULL,
	`reason` text NOT NULL,
	`description` text NOT NULL,
	`status` text DEFAULT 'OPEN' NOT NULL,
	`resolution` text,
	`resolution_note` text,
	`resolved_by` text,
	`resolved_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`opened_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`resolved_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "disputes_reason_check" CHECK("disputes"."reason" in ('NOT_AS_DESCRIBED', 'DAMAGED', 'NOT_RECEIVED', 'OTHER')),
	CONSTRAINT "disputes_status_check" CHECK("disputes"."status" in ('OPEN', 'RESOLVED_REFUND', 'RESOLVED_RELEASE', 'RESOLVED_SPLIT')),
	CONSTRAINT "disputes_resolution_check" CHECK("disputes"."resolution" is null or "disputes"."resolution" in ('REFUND', 'RELEASE', 'SPLIT'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `disputes_order_id_unique` ON `disputes` (`order_id`);--> statement-breakpoint
CREATE TABLE `email_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`to_email` text NOT NULL,
	`subject` text NOT NULL,
	`body` text NOT NULL,
	`token_link` text,
	`read_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `email_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`type` text NOT NULL,
	`token_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "email_tokens_type_check" CHECK("email_tokens"."type" in ('EMAIL_VERIFICATION', 'PASSWORD_RESET'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `email_tokens_token_hash_unique` ON `email_tokens` (`token_hash`);--> statement-breakpoint
CREATE TABLE `idempotency_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`key` text NOT NULL,
	`endpoint` text NOT NULL,
	`request_hash` text NOT NULL,
	`status_code` integer NOT NULL,
	`response_json` text,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idempotency_keys_user_id_key_endpoint_unique` ON `idempotency_keys` (`user_id`,`key`,`endpoint`);--> statement-breakpoint
CREATE TABLE `kyc_submissions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`full_name` text NOT NULL,
	`id_type` text NOT NULL,
	`id_number` text NOT NULL,
	`document_path` text NOT NULL,
	`document_mime` text NOT NULL,
	`status` text DEFAULT 'PENDING' NOT NULL,
	`rejection_reason` text,
	`reviewed_by` text,
	`reviewed_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reviewed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "kyc_submissions_id_type_check" CHECK("kyc_submissions"."id_type" in ('CIN', 'PASSPORT')),
	CONSTRAINT "kyc_submissions_status_check" CHECK("kyc_submissions"."status" in ('PENDING', 'APPROVED', 'REJECTED'))
);
--> statement-breakpoint
CREATE TABLE `ledger_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_type` text NOT NULL,
	`owner_id` text NOT NULL,
	`kind` text NOT NULL,
	`currency` text NOT NULL,
	CONSTRAINT "ledger_accounts_owner_type_check" CHECK("ledger_accounts"."owner_type" in ('USER', 'SYSTEM', 'PLATFORM')),
	CONSTRAINT "ledger_accounts_owner_id_check" CHECK(("ledger_accounts"."owner_type" = 'USER') or ("ledger_accounts"."owner_type" = 'SYSTEM' and "ledger_accounts"."owner_id" = 'SYSTEM') or ("ledger_accounts"."owner_type" = 'PLATFORM' and "ledger_accounts"."owner_id" = 'PLATFORM')),
	CONSTRAINT "ledger_accounts_kind_check" CHECK("ledger_accounts"."kind" in ('USER_MAD', 'USER_AM_AVAILABLE', 'USER_AM_HELD', 'PLATFORM_AM_ESCROW', 'PLATFORM_AM_REVENUE', 'SYSTEM_MAD', 'SYSTEM_AM')),
	CONSTRAINT "ledger_accounts_currency_check" CHECK("ledger_accounts"."currency" in ('MAD', 'AM'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_accounts_owner_kind_currency_unique` ON `ledger_accounts` (`owner_type`,`owner_id`,`kind`,`currency`);--> statement-breakpoint
CREATE TABLE `ledger_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`transaction_id` text NOT NULL,
	`account_id` text NOT NULL,
	`amount` integer NOT NULL,
	FOREIGN KEY (`transaction_id`) REFERENCES `ledger_transactions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `ledger_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ledger_entries_amount_check" CHECK("ledger_entries"."amount" <> 0)
);
--> statement-breakpoint
CREATE INDEX `ledger_entries_account_id_idx` ON `ledger_entries` (`account_id`);--> statement-breakpoint
CREATE INDEX `ledger_entries_transaction_id_idx` ON `ledger_entries` (`transaction_id`);--> statement-breakpoint
CREATE TABLE `ledger_transactions` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`reference_type` text NOT NULL,
	`reference_id` text NOT NULL,
	`description` text,
	`created_by` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ledger_transactions_type_check" CHECK("ledger_transactions"."type" in ('WELCOME_BONUS_MAD', 'DEMO_TOPUP_MAD', 'BUY_AM', 'SELL_AM', 'LISTING_FEE', 'EDIT_FEE', 'REMOVAL_FEE', 'OFFER_FEE', 'OFFER_HOLD', 'OFFER_HOLD_RELEASE', 'OFFER_HOLD_DIFFERENCE', 'OFFER_HOLD_TO_ESCROW', 'BUY_NOW_ESCROW', 'ESCROW_RELEASE', 'ESCROW_REFUND', 'ESCROW_SPLIT', 'FEE_CREDIT'))
);
--> statement-breakpoint
CREATE TABLE `listing_images` (
	`id` text PRIMARY KEY NOT NULL,
	`listing_id` text NOT NULL,
	`path` text NOT NULL,
	`mime` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`listing_id`) REFERENCES `listings`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `listings` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`category_id` text NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`condition` text NOT NULL,
	`city` text NOT NULL,
	`ask_am` integer NOT NULL,
	`min_offer_am` integer NOT NULL,
	`shipping_am` integer NOT NULL,
	`initial_ask_am` integer NOT NULL,
	`offer_count` integer DEFAULT 0 NOT NULL,
	`price_drop_enabled` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'ACTIVE' NOT NULL,
	`expires_at` integer NOT NULL,
	`sold_at` integer,
	`removed_at` integer,
	`removal_reason` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`seller_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "listings_condition_check" CHECK("listings"."condition" in ('NEUF', 'COMME_NEUF', 'BON_ETAT', 'USAGE')),
	CONSTRAINT "listings_status_check" CHECK("listings"."status" in ('ACTIVE', 'PAUSED', 'SOLD', 'EXPIRED', 'REMOVED')),
	CONSTRAINT "listings_ask_am_check" CHECK("listings"."ask_am" > 0),
	CONSTRAINT "listings_min_offer_am_check" CHECK("listings"."min_offer_am" > 0),
	CONSTRAINT "listings_shipping_am_check" CHECK("listings"."shipping_am" >= 0),
	CONSTRAINT "listings_initial_ask_am_check" CHECK("listings"."initial_ask_am" > 0),
	CONSTRAINT "listings_min_offer_lte_ask_check" CHECK("listings"."min_offer_am" <= "listings"."ask_am"),
	CONSTRAINT "listings_offer_count_check" CHECK("listings"."offer_count" >= 0),
	CONSTRAINT "listings_price_drop_enabled_check" CHECK("listings"."price_drop_enabled" in (0, 1))
);
--> statement-breakpoint
CREATE INDEX `listings_status_expires_at_idx` ON `listings` (`status`,`expires_at`);--> statement-breakpoint
CREATE INDEX `listings_category_id_status_idx` ON `listings` (`category_id`,`status`);--> statement-breakpoint
CREATE INDEX `listings_seller_id_idx` ON `listings` (`seller_id`);--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`type` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`link` text,
	`read_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "notifications_type_check" CHECK("notifications"."type" in ('EMAIL_VERIFICATION', 'PASSWORD_RESET', 'KYC_SUBMITTED', 'KYC_APPROVED', 'KYC_REJECTED', 'WALLET_TOPUP', 'AM_PURCHASE', 'AM_REDEMPTION', 'LISTING_PUBLISHED', 'LISTING_PAUSED', 'LISTING_RESUMED', 'LISTING_REMOVED', 'LISTING_EXPIRED', 'LISTING_SOLD', 'OFFER_RECEIVED', 'OFFER_ACCEPTED', 'OFFER_REJECTED', 'OFFER_COUNTERED', 'OFFER_WITHDRAWN', 'OFFER_EXPIRED', 'ORDER_FUNDED', 'ORDER_SHIPPED', 'ORDER_DELIVERED', 'ORDER_COMPLETED', 'ORDER_CANCELLED', 'ORDER_DISPUTED', 'DISPUTE_RESOLVED', 'REVIEW_RECEIVED'))
);
--> statement-breakpoint
CREATE INDEX `notifications_user_id_read_at_idx` ON `notifications` (`user_id`,`read_at`);--> statement-breakpoint
CREATE TABLE `offers` (
	`id` text PRIMARY KEY NOT NULL,
	`listing_id` text NOT NULL,
	`buyer_id` text NOT NULL,
	`seller_id` text NOT NULL,
	`amount_am` integer NOT NULL,
	`shipping_am` integer NOT NULL,
	`fee_am` integer NOT NULL,
	`kind` text DEFAULT 'BUYER_OFFER' NOT NULL,
	`parent_offer_id` text,
	`status` text DEFAULT 'PENDING' NOT NULL,
	`expires_at` integer NOT NULL,
	`responded_at` integer,
	`listing_snapshot_json` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`listing_id`) REFERENCES `listings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`buyer_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`seller_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_offer_id`) REFERENCES `offers`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "offers_amount_am_check" CHECK("offers"."amount_am" > 0),
	CONSTRAINT "offers_shipping_am_check" CHECK("offers"."shipping_am" >= 0),
	CONSTRAINT "offers_fee_am_check" CHECK("offers"."fee_am" >= 0),
	CONSTRAINT "offers_kind_check" CHECK("offers"."kind" in ('BUYER_OFFER', 'SELLER_COUNTER')),
	CONSTRAINT "offers_status_check" CHECK("offers"."status" in ('PENDING', 'WITHDRAWN', 'REJECTED', 'COUNTERED', 'ACCEPTED', 'EXPIRED', 'CANCELLED')),
	CONSTRAINT "offers_parent_check" CHECK((("offers"."kind" = 'BUYER_OFFER' and "offers"."parent_offer_id" is null) or ("offers"."kind" = 'SELLER_COUNTER' and "offers"."parent_offer_id" is not null and "offers"."parent_offer_id" <> "offers"."id")))
);
--> statement-breakpoint
CREATE INDEX `offers_listing_id_status_idx` ON `offers` (`listing_id`,`status`);--> statement-breakpoint
CREATE INDEX `offers_buyer_id_status_idx` ON `offers` (`buyer_id`,`status`);--> statement-breakpoint
CREATE INDEX `offers_seller_id_status_idx` ON `offers` (`seller_id`,`status`);--> statement-breakpoint
CREATE INDEX `offers_expires_at_idx` ON `offers` (`expires_at`);--> statement-breakpoint
CREATE TABLE `orders` (
	`id` text PRIMARY KEY NOT NULL,
	`listing_id` text NOT NULL,
	`offer_id` text,
	`buyer_id` text NOT NULL,
	`seller_id` text NOT NULL,
	`item_price_am` integer NOT NULL,
	`shipping_am` integer NOT NULL,
	`total_am` integer NOT NULL,
	`fee_am` integer NOT NULL,
	`status` text DEFAULT 'FUNDED' NOT NULL,
	`shipping_address_json` text NOT NULL,
	`carrier` text,
	`tracking_number` text,
	`ship_by_at` integer NOT NULL,
	`shipped_at` integer,
	`delivered_at` integer,
	`auto_confirm_at` integer,
	`dispute_window_ends_at` integer,
	`completed_at` integer,
	`cancelled_at` integer,
	`cancel_reason` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`listing_id`) REFERENCES `listings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`offer_id`) REFERENCES `offers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`buyer_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`seller_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "orders_item_price_am_check" CHECK("orders"."item_price_am" > 0),
	CONSTRAINT "orders_shipping_am_check" CHECK("orders"."shipping_am" >= 0),
	CONSTRAINT "orders_total_am_check" CHECK("orders"."total_am" > 0),
	CONSTRAINT "orders_fee_am_check" CHECK("orders"."fee_am" >= 0),
	CONSTRAINT "orders_total_am_sum_check" CHECK("orders"."total_am" = "orders"."item_price_am" + "orders"."shipping_am"),
	CONSTRAINT "orders_status_check" CHECK("orders"."status" in ('FUNDED', 'SHIPPED', 'DELIVERED', 'DISPUTED', 'REFUNDED', 'COMPLETED', 'SPLIT', 'CANCELLED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orders_offer_id_unique` ON `orders` (`offer_id`);--> statement-breakpoint
CREATE INDEX `orders_buyer_id_status_idx` ON `orders` (`buyer_id`,`status`);--> statement-breakpoint
CREATE INDEX `orders_seller_id_status_idx` ON `orders` (`seller_id`,`status`);--> statement-breakpoint
CREATE INDEX `orders_ship_by_at_idx` ON `orders` (`ship_by_at`);--> statement-breakpoint
CREATE INDEX `orders_dispute_window_ends_at_idx` ON `orders` (`dispute_window_ends_at`);--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`buyer_id` text NOT NULL,
	`seller_id` text NOT NULL,
	`rating` integer NOT NULL,
	`comment` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`buyer_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`seller_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "reviews_rating_check" CHECK("reviews"."rating" between 1 and 5)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reviews_order_id_unique` ON `reviews` (`order_id`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`csrf_token` text NOT NULL,
	`expires_at` integer NOT NULL,
	`ip` text,
	`user_agent` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_hash_unique` ON `sessions` (`token_hash`);--> statement-breakpoint
CREATE INDEX `sessions_user_id_idx` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`password_hash` text NOT NULL,
	`name` text NOT NULL,
	`role` text DEFAULT 'USER' NOT NULL,
	`status` text DEFAULT 'ACTIVE' NOT NULL,
	`email_verified_at` integer,
	`kyc_status` text DEFAULT 'NOT_SUBMITTED' NOT NULL,
	`default_address_json` text,
	`welcome_bonus_granted_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	CONSTRAINT "users_role_check" CHECK("users"."role" in ('USER', 'ADMIN')),
	CONSTRAINT "users_status_check" CHECK("users"."status" in ('ACTIVE', 'SUSPENDED')),
	CONSTRAINT "users_kyc_status_check" CHECK("users"."kyc_status" in ('NOT_SUBMITTED', 'PENDING', 'APPROVED', 'REJECTED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);