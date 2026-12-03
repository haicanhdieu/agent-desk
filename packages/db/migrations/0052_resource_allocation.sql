CREATE TABLE "resource_allocations" (
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"dimension" text NOT NULL,
	"guaranteed" bigint NOT NULL,
	"maximum" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "resource_allocations_pkey" PRIMARY KEY("org_id","project_id","dimension"),
	CONSTRAINT "resource_allocations_dimension_check" CHECK ("resource_allocations"."dimension" in ('cpu','memory')),
	CONSTRAINT "resource_allocations_guaranteed_check" CHECK ("resource_allocations"."guaranteed" >= 0),
	CONSTRAINT "resource_allocations_maximum_check" CHECK ("resource_allocations"."maximum" >= "resource_allocations"."guaranteed")
);
--> statement-breakpoint
ALTER TABLE "resource_allocations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "platform_org_allocations" (
	"target_org_id" uuid NOT NULL,
	"dimension" text NOT NULL,
	"guaranteed" bigint NOT NULL,
	"maximum" bigint NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "platform_org_allocations_pkey" PRIMARY KEY("target_org_id","dimension"),
	CONSTRAINT "platform_org_allocations_dimension_check" CHECK ("platform_org_allocations"."dimension" in ('cpu','memory')),
	CONSTRAINT "platform_org_allocations_guaranteed_check" CHECK ("platform_org_allocations"."guaranteed" >= 0),
	CONSTRAINT "platform_org_allocations_maximum_check" CHECK ("platform_org_allocations"."maximum" >= "platform_org_allocations"."guaranteed")
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "runner_cpu_millicores" integer;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "runner_memory_mib" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "reserved_cpu_millicores" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "reserved_memory_mib" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "wait_reason" text;--> statement-breakpoint
ALTER TABLE "resource_allocations" ADD CONSTRAINT "resource_allocations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "resource_allocations_project_idx" ON "resource_allocations" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_runner_cpu_check" CHECK ("projects"."runner_cpu_millicores" > 0);--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_runner_memory_check" CHECK ("projects"."runner_memory_mib" > 0);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "resource_allocations" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
-- Hand-written: FORCE RLS binds the owner too; the app role gets DML only.
ALTER TABLE "resource_allocations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "resource_allocations" TO agentdesk_app;--> statement-breakpoint
-- Hand-written: a platform table (no org_id, no RLS, ADR-0044); SELECT, INSERT and UPDATE only.
GRANT SELECT, INSERT, UPDATE ON "platform_org_allocations" TO agentdesk_app;--> statement-breakpoint
-- Hand-written backfill: a 0/0 row per dimension for every existing org (a missing row also reads as 0/0, fail closed).
-- Idempotent: `on conflict do nothing`. Non-uuid organization ids are skipped, as in 0035.
INSERT INTO "platform_org_allocations" ("target_org_id", "dimension", "guaranteed", "maximum")
SELECT o.id::uuid, d.dimension, 0, 0
FROM "organization" o
CROSS JOIN (VALUES ('cpu'), ('memory')) AS d(dimension)
WHERE o.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
ON CONFLICT DO NOTHING;
