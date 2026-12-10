import type { EffectDatabase } from "@/db/database"
import { getLockVersionColumn, optimisticLock } from "@/db/lib/optimistic-locking"
import { getColumnRefinements } from "@/db/lib/columns"
import {
  and,
  eq,
  getColumns,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
} from "drizzle-orm"
import {
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
} from "drizzle-orm/effect-schema"
import {
  primaryKey as nativePrimaryKey,
  getTableConfig,
  type PrimaryKeyBuilder,
  type AnyPgColumn,
  snakeCase,
  type AnyPgColumnBuilder,
  type AnyPgTable,
  type PgBuildExtraConfigColumns,
  type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core"
import { Data, Effect, Predicate, Schema, Struct } from "effect"

// Database imports the model definitions. Resolve it when a write runs.
const modelDatabase = Effect.flatMap(
  Effect.promise(() => import("@/db/database")),
  ({ Database }) => Database,
)

function withTransaction<A, E, R>(write: (db: EffectDatabase) => Effect.Effect<A, E, R>) {
  return Effect.flatMap(modelDatabase, (db) => db.$client.withTransaction(write(db)))
}

type Row<T extends AnyPgTable> = InferSelectModel<T>
type Name<T extends AnyPgTable> = keyof Row<T> & string
type ModelTable<
  TableName extends string,
  Columns extends Record<string, AnyPgColumnBuilder>,
> = ReturnType<typeof snakeCase.table<TableName, Columns>>
type Identity<T extends AnyPgTable, K extends Name<T>> = Pick<Row<T>, K> &
  ("lockVersion" extends Name<T>
    ? { readonly lockVersion: number }
    : { readonly lockVersion?: never })
class ValidationError extends Data.TaggedError("ValidationError")<{
  readonly phase: string
}> {
  override readonly message = "The record does not satisfy its validation rules"
}
class NotFound extends Data.TaggedError("NotFound") {}
const invalid = (phase: string) => new ValidationError({ phase })
function validate<A>(schema: Schema.Codec<A>, value: unknown, phase: string) {
  return Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value).pipe(
    Effect.mapError(() => invalid(phase)),
  )
}

function copyWriteValue(input: unknown, ancestors = new Set<object>()): unknown {
  if (typeof input === "function" || typeof input === "symbol") throw invalid("input")
  if (typeof input !== "object" || input === null) return input
  if (input instanceof Date) return new Date(Date.prototype.getTime.call(input))
  const array = Array.isArray(input)
  const prototype: unknown = Object.getPrototypeOf(input)
  if (
    ancestors.has(input) ||
    (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
  )
    throw invalid("input")
  ancestors.add(input)
  const entries = Object.fromEntries(
    Reflect.ownKeys(input).map((key) => {
      if (
        typeof key !== "string" ||
        (array &&
          key !== "length" &&
          (!/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= input.length))
      )
        throw invalid("input")
      return [key, copyWriteValue(Reflect.get(input, key), ancestors)]
    }),
  )
  ancestors.delete(input)
  return array ? Object.assign([], entries) : entries
}

function writeInput<A>(
  schema: Schema.Codec<A>,
  value: unknown,
  phase: string,
  keys?: readonly string[],
) {
  try {
    const snapshot = copyWriteValue(
      keys && Predicate.isObject(value)
        ? Object.fromEntries(
            keys
              .filter((key) => Object.hasOwn(value, key))
              .map((key) => [key, Reflect.get(value, key)]),
          )
        : value,
    )
    if (
      !keys &&
      (!Predicate.isObject(snapshot) ||
        Object.getPrototypeOf(snapshot) !== Object.prototype ||
        Object.values(snapshot).includes(undefined))
    )
      return Effect.fail(invalid("input"))
    return validate(schema, snapshot, phase)
  } catch {
    return Effect.fail(invalid("input"))
  }
}

function lazy<A>(make: () => A) {
  let value: A | undefined
  return () => (value ??= make())
}

const modelProperties = ["schema", "insert", "update", "delete"] as const

// Compile-only markers retain the selected keys that native constraint builders erase.
declare const columnKey: unique symbol
declare const primaryKeys: unique symbol
type ModelColumns<C extends Record<string, AnyPgColumnBuilder>> = {
  [P in keyof C]: PgBuildExtraConfigColumns<C>[P] & { readonly [columnKey]: P }
}
type KeyColumn = AnyPgColumn & { readonly [columnKey]: PropertyKey }
type ModelPrimaryKey<K> = PrimaryKeyBuilder & { readonly [primaryKeys]: K }
type ModelConstraint = Exclude<PgTableExtraConfigValue, PrimaryKeyBuilder>

export const primaryKey = nativePrimaryKey as <
  const C extends [KeyColumn, ...KeyColumn[]],
>(config: {
  columns: C
  name?: string
}) => ModelPrimaryKey<C[number][typeof columnKey]>

export function defineTable<
  TableName extends string,
  Columns extends Record<string, AnyPgColumnBuilder>,
  const K extends Name<ModelTable<TableName, Columns>>,
>(
  name: TableName,
  columns: Columns & { readonly [P in (typeof modelProperties)[number]]?: never },
  constraints: (
    table: ModelColumns<Columns>,
  ) => [ModelPrimaryKey<K>, ...(ModelConstraint | ModelConstraint[])[]],
) {
  if (modelProperties.some((name) => Object.hasOwn(columns, name)))
    throw new Error("Model columns cannot use schema, insert, update or delete")
  const table = snakeCase.table<TableName, Columns>(name, columns, (fields) =>
    constraints(fields as ModelColumns<Columns>),
  )
  type T = typeof table
  const native: AnyPgTable = table
  const tableColumns = getColumns(native)
  const version = getLockVersionColumn(tableColumns)
  const rowSchema = lazy(() => {
    const refinements = getColumnRefinements(columns)
    const select = createSelectSchema(native, refinements)
    const schema = select as unknown as Schema.Struct<{
      [P in Name<T>]: Schema.Codec<Row<T>[P]>
    }> &
      Schema.Codec<Row<T>>
    return { select, schema, refinements }
  })
  const insertSchema = lazy(() => createInsertSchema(native, rowSchema().refinements as object))
  const prepare = lazy(() => {
    const { select, refinements } = rowSchema()
    const primaryKeys = getTableConfig(native).primaryKeys
    const names = new Map(Object.entries(tableColumns).map(([name, column]) => [column.name, name]))
    const key = primaryKeys[0]?.columns.map((column) => names.get(column.name) ?? "") ?? []
    if (
      primaryKeys.length !== 1 ||
      !key.includes("id") ||
      new Set(key).size !== key.length ||
      key.some((name) => !tableColumns[name]?.notNull || name === "lockVersion")
    )
      throw new Error(
        "The primary key must include id, contain only nonnullable columns, and exclude lockVersion",
      )
    const identityFields = [...key, "lockVersion"]
    const patchSchema = (
      createUpdateSchema(native, refinements) as Schema.Struct<
        Record<string, Schema.Codec<unknown>>
      >
    ).mapFields(Struct.omit(identityFields))
    const identitySchema = select.mapFields(Struct.pick(version ? identityFields : key))
    const keyColumns = Struct.pick(tableColumns, key)
    return { identityFields, patchSchema, identitySchema, keyColumns }
  })
  function writeTarget(key: Identity<T, K>, scope?: SQL) {
    const { identityFields, identitySchema, keyColumns } = prepare()
    return writeInput(identitySchema, key, "key", identityFields).pipe(
      Effect.map((identity) => {
        const lock = version && optimisticLock(version, identity.lockVersion)
        return {
          nextVersion: lock?.nextVersion,
          where: and(
            scope,
            lock?.where,
            ...Object.entries(keyColumns).map(([name, col]) => eq(col, identity[name])),
          ),
        }
      }),
    )
  }

  const methods = {
    get schema() {
      return rowSchema().schema
    },
    insert(input: InferInsertModel<T>) {
      return writeInput(insertSchema(), input, "insert").pipe(
        Effect.flatMap((patch) =>
          withTransaction((db) =>
            db
              .insert(native)
              .values(patch)
              .returning()
              .pipe(
                Effect.flatMap(([row]) => validate<Row<T>>(rowSchema().schema, row, "persisted")),
              ),
          ),
        ),
        Effect.withSpan(`Table.${name}.insert`),
      )
    },
    update(
      key: Identity<T, K>,
      input: Partial<Omit<InferInsertModel<T>, K | "lockVersion">>,
      scope?: SQL,
    ) {
      const values = writeInput(prepare().patchSchema, input, "patch")
      const target = writeTarget(key, scope)
      return Effect.gen(function* () {
        const patch = yield* values
        const fields = Object.keys(patch)
        if (!version && fields.length === 0) return yield* invalid("patch")
        const { nextVersion, where } = yield* target
        return yield* withTransaction((db) =>
          Effect.gen(function* () {
            // Exclude replaced columns so a corrupt credential can be repaired without decoding it.
            const [current] = yield* db
              .select(Struct.omit(tableColumns, fields))
              .from(native)
              .where(where)
              .for("update")
            if (!current) return yield* new NotFound()
            const changes =
              nextVersion === undefined ? patch : { ...patch, lockVersion: nextVersion }
            yield* validate(rowSchema().schema, { ...current, ...changes }, "candidate")
            const [row] = yield* db.update(native).set(changes).where(where).returning()
            if (!row) return yield* new NotFound()
            return yield* validate<Row<T>>(rowSchema().schema, row, "persisted")
          }),
        )
      }).pipe(Effect.withSpan(`Table.${name}.update`))
    },
    delete: (key: Identity<T, K>) =>
      writeTarget(key).pipe(
        Effect.flatMap(({ where }) =>
          withTransaction((db) =>
            Effect.gen(function* () {
              const rows = yield* db.delete(native).where(where).returning({ id: tableColumns.id! })
              if (!rows.length) return yield* new NotFound()
            }),
          ),
        ),
        Effect.withSpan(`Table.${name}.delete`),
      ),
  }
  // Preserve the lazy schema getter on the native table.
  return Object.defineProperties(table, Object.getOwnPropertyDescriptors(methods)) as T &
    typeof methods
}
