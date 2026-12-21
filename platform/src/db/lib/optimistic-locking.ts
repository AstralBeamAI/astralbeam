import { LockVersionSchema } from "@/lib/schemas"
import { Schema } from "effect"
import { eq } from "drizzle-orm"
import type { AnyPgColumn } from "drizzle-orm/pg-core"

const decodeLockVersion = Schema.decodeUnknownSync(LockVersionSchema)

export function getLockVersionColumn(columns: Readonly<Record<string, AnyPgColumn>>) {
  const column = columns.lockVersion
  if (
    column &&
    (column.columnType !== "PgInteger" ||
      !column.notNull ||
      column.generated ||
      column.generatedIdentity)
  )
    throw new Error("lockVersion must be a mutable nonnullable integer")
  return column
}

export function optimisticLock(column: AnyPgColumn, expectedLockVersion: unknown) {
  const version = decodeLockVersion(expectedLockVersion)
  return { where: eq(column, version), nextVersion: version + 1 }
}
