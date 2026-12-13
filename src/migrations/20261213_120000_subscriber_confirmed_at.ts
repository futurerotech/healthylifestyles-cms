import { type MigrateDownArgs, type MigrateUpArgs, sql } from '@payloadcms/db-postgres'

// Double opt-in evidence: one nullable column. Additive only; no existing row is read or
// rewritten, so every current subscriber stays unconfirmed (NULL).
// Prepared offline; applied only by an authorized release, never by this branch.
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "subscribers" ADD COLUMN IF NOT EXISTS "confirmed_at" timestamp(3) with time zone;
  `)
}

// Preserve confirmation evidence on rollback; the extra nullable column is harmless.
export async function down(_args: MigrateDownArgs): Promise<void> {}
