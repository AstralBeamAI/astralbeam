import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

import {
  DisplayNameSchema,
  strictParseOptions,
  NonEmptyStringSchema,
  enumSchema,
} from "../schemas.ts"

const secretString = NonEmptyStringSchema.pipe(
  Schema.check(Schema.isTrimmed()),
  Schema.check(Schema.isMaxLength(16_384)),
)

const nonEmptyTrimmedString = NonEmptyStringSchema.pipe(
  Schema.check(Schema.isTrimmed()),
  Schema.check(Schema.isMaxLength(256)),
)

export const SandboxProviderNameSchema = DisplayNameSchema

const DaytonaSandboxOptionsSchema = Schema.Struct({
  target: enumSchema(["us", "eu"]),
  snapshot: nonEmptyTrimmedString,
})

export const SandboxImageSchema = nonEmptyTrimmedString.check(
  Schema.isPattern(/^[a-z0-9][\w.:/@-]*$/, {
    message: "Use an OCI image reference, such as ghcr.io/astralbeamai/sandbox:latest.",
  }),
)
const EmptySandboxConfigurationSchema = Schema.Record(
  Schema.String,
  Schema.Never.annotate({ message: "This field is not allowed" }),
)
const ApiKeyCredentialsSchema = Schema.Struct({ apiKey: secretString })
const E2BSandboxOptionsSchema = Schema.Struct({ template: nonEmptyTrimmedString })
const VercelSandboxOptionsSchema = Schema.Struct({
  teamId: nonEmptyTrimmedString,
  projectId: nonEmptyTrimmedString,
  runtime: enumSchema(["node24", "node22", "python3.13"]),
})
const VercelSandboxCredentialsSchema = Schema.Struct({ token: secretString })

function providerConfiguration<
  const Id extends string,
  Options extends Schema.Top,
  Credentials extends Schema.Top,
>(id: Id, options: Options, credentials: Credentials) {
  return Schema.Struct({ providerType: Schema.Literal(id), options, credentials })
}

export const SandboxProviderConfigurationSchema = Schema.Union([
  providerConfiguration(
    "browser-javascript",
    EmptySandboxConfigurationSchema,
    EmptySandboxConfigurationSchema,
  ),
  providerConfiguration("daytona", DaytonaSandboxOptionsSchema, ApiKeyCredentialsSchema),
  providerConfiguration("docker", EmptySandboxConfigurationSchema, EmptySandboxConfigurationSchema),
  providerConfiguration("e2b", E2BSandboxOptionsSchema, ApiKeyCredentialsSchema),
  providerConfiguration(
    "microsandbox",
    EmptySandboxConfigurationSchema,
    EmptySandboxConfigurationSchema,
  ),
  providerConfiguration("sprites", EmptySandboxConfigurationSchema, ApiKeyCredentialsSchema),
  providerConfiguration("vercel", VercelSandboxOptionsSchema, VercelSandboxCredentialsSchema),
]).pipe(Schema.toTaggedUnion("providerType"))

export const SANDBOX_PROVIDER_IDS = SandboxProviderConfigurationSchema.discriminants
export const SandboxProviderIdSchema = enumSchema(SANDBOX_PROVIDER_IDS)
export type SandboxProviderId = typeof SandboxProviderIdSchema.Type

const providerCases = SandboxProviderConfigurationSchema.cases
export type SandboxProviderOptions = {
  [P in SandboxProviderId]: (typeof providerCases)[P]["Type"]["options"]
}
export type SandboxProviderCredentials = {
  [P in SandboxProviderId]: (typeof providerCases)[P]["Type"]["credentials"]
}

const providerOptionCases: {
  [P in SandboxProviderId]: { fields: { options: Schema.Decoder<SandboxProviderOptions[P]> } }
} = providerCases

export const SandboxProviderOptionsSchema = Schema.Union(
  SandboxProviderConfigurationSchema.members.map((member) => member.fields.options),
)
export const SandboxProviderCredentialsSchema = Schema.Union(
  SandboxProviderConfigurationSchema.members.map((member) => member.fields.credentials),
)

const SANDBOX_CONNECTION_ERROR_CODES = [
  "cancelled",
  "timeout",
  "authentication",
  "quota",
  "not_found",
  "provider_error",
  "cleanup_failed",
] as const
export type SandboxConnectionErrorCode = (typeof SANDBOX_CONNECTION_ERROR_CODES)[number]

export const SandboxConnectionErrorCodeSchema = enumSchema(SANDBOX_CONNECTION_ERROR_CODES)
const SandboxTestedAtSchema = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value) => {
      const parsed = new Date(value)
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value
    }),
  ),
)
export const SandboxTestMetadataSchema = Schema.Struct({
  status: enumSchema(["success", "failure", "configured"]),
  testedAt: SandboxTestedAtSchema,
  errorCode: Schema.optionalKey(SandboxConnectionErrorCodeSchema),
})

export type SandboxTestMetadata = typeof SandboxTestMetadataSchema.Type

/** Rejects unknown or provider-mismatched fields before a configuration is stored or returned. */
export function decodeProviderOptions<Provider extends SandboxProviderId>(
  provider: Provider,
  value: unknown,
): Effect.Effect<SandboxProviderOptions[Provider], Schema.SchemaError> {
  return Schema.decodeUnknownEffect(
    providerOptionCases[provider].fields.options,
    strictParseOptions,
  )(value)
}

export function isProviderCredentials<Provider extends SandboxProviderId>(
  provider: Provider,
  value: unknown,
): value is SandboxProviderCredentials[Provider] {
  return Schema.is(providerCases[provider].fields.credentials)(value)
}
