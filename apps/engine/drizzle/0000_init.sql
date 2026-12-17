CREATE TABLE "accounts" (
	"email" text PRIMARY KEY NOT NULL,
	"refresh_token_enc" text NOT NULL,
	"history_id" text,
	"watch_expiration" bigint,
	"watch_history_id" text,
	"last_sync_at" timestamp with time zone,
	"last_sync_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"account_email" text NOT NULL,
	"gmail_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"internal_date" bigint NOT NULL,
	"from_addr" text DEFAULT '' NOT NULL,
	"from_name" text DEFAULT '' NOT NULL,
	"to_addr" text DEFAULT '' NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"snippet" text DEFAULT '' NOT NULL,
	"label_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"has_attachment" boolean DEFAULT false NOT NULL,
	"body_text" text,
	"body_html" text,
	"body_fetched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_account_email_gmail_id_pk" PRIMARY KEY("account_email","gmail_id")
);
--> statement-breakpoint
CREATE TABLE "sync_state" (
	"account_email" text PRIMARY KEY NOT NULL,
	"last_outcome" text DEFAULT 'never' NOT NULL,
	"last_error" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"total_syncs" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_account_email_accounts_email_fk" FOREIGN KEY ("account_email") REFERENCES "public"."accounts"("email") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_account_email_accounts_email_fk" FOREIGN KEY ("account_email") REFERENCES "public"."accounts"("email") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messages_account_date_idx" ON "messages" USING btree ("account_email","internal_date");--> statement-breakpoint
CREATE INDEX "messages_date_idx" ON "messages" USING btree ("internal_date");--> statement-breakpoint
CREATE INDEX "messages_account_thread_idx" ON "messages" USING btree ("account_email","thread_id");