import { SANDBOX_PROVIDER_IDS, type SandboxProviderId } from "./schemas.ts"

export type SandboxProviderDescriptor = {
  id: SandboxProviderId
  label: string
  setupUrl: string
  credentialLabel: string | null
}

const SANDBOX_PROVIDER_DESCRIPTORS = {
  "browser-javascript": {
    label: "Browser JavaScript",
    setupUrl: "/docs/sdk/sandbox",
    credentialLabel: null,
  },
  daytona: {
    label: "Daytona",
    setupUrl: "https://www.daytona.io/docs/api-keys/",
    credentialLabel: "API key",
  },
  docker: {
    label: "Docker",
    setupUrl: "/docs/dashboard/sandboxes#docker",
    credentialLabel: null,
  },
  e2b: {
    label: "E2B",
    setupUrl: "https://e2b.dev/docs/quickstart",
    credentialLabel: "API key",
  },
  sprites: {
    label: "Sprites",
    setupUrl: "https://docs.sprites.dev/cli/authentication/",
    credentialLabel: "API token",
  },
  microsandbox: {
    label: "Microsandbox",
    setupUrl: "/docs/dashboard/sandboxes#microsandbox",
    credentialLabel: null,
  },
  vercel: {
    label: "Vercel",
    setupUrl: "https://vercel.com/docs/sandbox",
    credentialLabel: "Access token",
  },
} as const satisfies Record<SandboxProviderId, Omit<SandboxProviderDescriptor, "id">>

export const sandboxProviderDescriptors: SandboxProviderDescriptor[] = SANDBOX_PROVIDER_IDS.map(
  (id) => ({ id, ...SANDBOX_PROVIDER_DESCRIPTORS[id] }),
)
