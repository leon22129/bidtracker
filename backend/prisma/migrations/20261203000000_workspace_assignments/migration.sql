CREATE TABLE "workspace_assignments" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "assigned_by_user_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "workspace_assignments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "workspace_assignments_workspace_id_user_id_key" ON "workspace_assignments"("workspace_id", "user_id");
CREATE INDEX "workspace_assignments_user_id_idx" ON "workspace_assignments"("user_id");
CREATE INDEX "workspace_assignments_assigned_by_user_id_idx" ON "workspace_assignments"("assigned_by_user_id");

ALTER TABLE "workspace_assignments"
ADD CONSTRAINT "workspace_assignments_workspace_id_fkey"
FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "workspace_assignments"
ADD CONSTRAINT "workspace_assignments_user_id_fkey"
FOREIGN KEY ("user_id") REFERENCES "users"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "workspace_assignments"
ADD CONSTRAINT "workspace_assignments_assigned_by_user_id_fkey"
FOREIGN KEY ("assigned_by_user_id") REFERENCES "users"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

INSERT INTO "workspace_assignments" ("id", "workspace_id", "user_id", "assigned_by_user_id", "created_at", "updated_at")
SELECT
  'legacy_owner_' || "id" || '_' || "owner_user_id",
  "id",
  "owner_user_id",
  "created_by_user_id",
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "workspaces"
ON CONFLICT ("workspace_id", "user_id") DO NOTHING;

INSERT INTO "workspace_assignments" ("id", "workspace_id", "user_id", "assigned_by_user_id", "created_at", "updated_at")
SELECT
  'legacy_manager_' || "id" || '_' || "manager_user_id",
  "id",
  "manager_user_id",
  "created_by_user_id",
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "workspaces"
WHERE "manager_user_id" IS NOT NULL
ON CONFLICT ("workspace_id", "user_id") DO NOTHING;
