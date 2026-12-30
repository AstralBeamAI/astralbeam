# Security Policy

## Reporting a vulnerability

Report vulnerabilities through GitHub's private vulnerability reporting at [Report a vulnerability](https://github.com/AstralBeamAI/astralbeam/security/advisories/new).

Please do not report suspected vulnerabilities in public issues, pull requests, or chat messages. Private reporting keeps the details out of public view until a fix is available.

A useful report includes:

- The affected project (`platform`, `website`, `sdk`, `cli`, or `examples`) and the version, tag, or commit you tested.
- Whether you reproduced it against a self-hosted deployment or AstralBeam Cloud.
- Steps to reproduce, the impact you believe it has, and any proof-of-concept code.
- Your starting role or access and any relevant agent settings or integrations.

Use accounts and test data you control. Redact secrets and customer data from any evidence.

## What to expect

- An acknowledgement within 3 business days.
- An initial assessment, including whether we can reproduce it, within 10 business days.
- Updates on the advisory thread as the fix progresses, and credit in the published advisory unless you ask us not to be named.

We are a small team, so these are targets rather than guarantees. If you have not heard back within the acknowledgement window, please add a comment to the advisory thread.

Coordinate public disclosure with us in the advisory thread. Find published advisories on <a href="https://github.com/AstralBeamAI/astralbeam/security/advisories" target="_blank" rel="noopener noreferrer">GitHub</a>.

## Supported versions

AstralBeam is pre-1.0. Only the latest published version is supported, which today means the newest `@astralbeam/sdk` release on npm and the current `main` for self-hosted deployments. Security fixes land on `main` and ship in the next release. There are no maintained older release lines and no backports, so upgrade to the latest version before reporting.

## Scope

The code in this repository is in scope, including the platform, website, SDK, CLI, and examples. Issues in third-party dependencies belong to their own maintainers, but tell us if AstralBeam's use of a dependency makes it exploitable here.

AstralBeam Cloud is also in scope. Report issues confined to host apps or connected services to their maintainers.

## Threat model

AstralBeam adds an agent sidebar to an existing web app. An Organization is an AstralBeam customer. A Tenant is one of that Organization's customers, and a TenantUser uses the embedded agent.

We consider unauthenticated callers, anyone trying to exceed their granted access, and anyone who can influence what the agent reads. Treat browser input, prompts, files, tool results, and model output as untrusted.

### Which boundaries does AstralBeam enforce?

- **Identity and access.** Report bypasses of Organization or Tenant isolation, conversation permissions, or the scope of a dashboard role, chat token, API key, or operator session. Authorized dashboard members and Tenant administrators can read saved conversations within their scopes.
- **Agent tools and output.** Report unauthorized tool use, access to another user's private MCP connection, credential exposure, or script execution through SDK-rendered content. For prompt injection, show an unauthorized disclosure or action, or a bypass of a control AstralBeam enforces.
- **Files and sandboxes.** Report unauthorized access to uploads, generated files, or other workspaces, or escapes from supported sandboxes.
- **Availability and usage.** Report disproportionate disruption or shared cost from limited activity, or a bypass of an enforced limit. Model calls already in flight can finish beyond the allowance. See [Usage limits](platform/src/routes/docs/-content/dashboard/usage-limits.md).

### What do we rely on?

- **Host apps** authenticate users and verify Tenant membership before minting short-lived chat tokens with a server-held Organization API key. They validate widget inputs and authorize tool actions on their backend, such as checking the signed-in user's permission to refund an order in their Tenant. See the [SDK security model](platform/src/routes/docs/-content/sdk/security.md).
- **Self-hosted operators** protect the host, deployment secrets, database, and storage, and configure HTTPS, trusted proxies, and access to `/configure`. See [Self-hosting security](platform/src/routes/docs/-content/self-hosting/security.md).
- **Configured providers** are trusted with the data and credentials needed for their assigned role. Their responses remain untrusted.

### How we triage

We triage by starting access, failed boundary, and impact. Optional AstralBeam security controls are in scope when enabled. Reports without a demonstrated security impact can still lead to hardening fixes.

## Dependency advisory assessments

Use `bun run audit` for repository dependency checks. Compare resolved versions with upstream security advisories when upgrading dependencies, since registry indexes can lag.

Root overrides select patched versions for restrictive transitive dependencies. Remove each override when its parents permit patched versions and the lockfile retains them without it.

- Miniflare pins Undici 7.30.1. The override selects <a href="https://github.com/nodejs/undici/releases/tag/v7.30.5" target="_blank" rel="noopener noreferrer">7.30.5</a>.
- Solid requests `~1.6.8` for both <a href="https://github.com/lxsmnsyc/seroval/releases" target="_blank" rel="noopener noreferrer">Seroval and seroval-plugins</a>. The overrides select 1.9.12 and 1.9.4 respectively.
- Exact OpenTelemetry pins require <a href="https://github.com/open-telemetry/opentelemetry-js/security/advisories/GHSA-qrww-3xmv-qhgm" target="_blank" rel="noopener noreferrer">resources 2.12.1</a> and <a href="https://github.com/open-telemetry/opentelemetry-js/security/advisories/GHSA-773w-m6cf-ww8g" target="_blank" rel="noopener noreferrer">core 2.12.2 and 3.2.0</a> within their respective major versions.
- Packages requesting Minimatch 10 use <a href="https://github.com/isaacs/minimatch/security/advisories/GHSA-j45f-28x4-x885" target="_blank" rel="noopener noreferrer">11.0.31</a>. Restrictive ws 8.x pins use <a href="https://github.com/websockets/ws/releases/tag/8.23.4" target="_blank" rel="noopener noreferrer">8.23.4</a>.
- `htmlparser2` requests domutils 3. The override selects <a href="https://github.com/advisories/GHSA-42h4-gpjh-8xhf" target="_blank" rel="noopener noreferrer">4.1.2</a> for the HTML parser used by `html-to-text`.
- The Daytona SDK override selects 0.234.3, which supports <a href="https://github.com/isaacs/node-tar/releases/tag/v8.2.3" target="_blank" rel="noopener noreferrer">tar 8</a> web streams.
- The `@better-auth/agent-auth` override aligns its exact Better Call pin with the patched 1.4.6 used by Better Auth. <a href="https://github.com/better-auth/better-call/security/advisories/GHSA-23w8-wx9r-vm57" target="_blank" rel="noopener noreferrer">Better Call advisory</a>
