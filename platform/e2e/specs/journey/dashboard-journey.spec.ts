import { baselineStatePath, writeBaseline } from "@e2e/baseline.ts"
import { captureMilestone } from "@e2e/capture.ts"
import { expect, test } from "@e2e/fixtures.ts"
import { makeRunIdentity } from "@e2e/identity.ts"
import { emailLink, waitForEmail } from "@e2e/mailbox.ts"
import { mailboxSmtpPort, operatorKey, platformUrl } from "@e2e/worktree.ts"
import { decodeJwt } from "jose"

/**
 * One continuous session over an empty deployment: configure it, create an account, verify its
 * email, create an organization, and then work through every organization page. Each step is
 * composed from the page objects in `e2e/pages`, so a narrower spec can reuse the same parts.
 *
 * This is also the suite's setup project. It ends by recording the configured deployment and the
 * signed-in owner, which every spec under `specs/features` depends on.
 */
test("an operator configures the deployment and an owner runs the dashboard end to end", async ({
  page,
  agents,
  apiKeys,
  auth,
  configure,
  members,
  models,
  onboarding,
  organizationDialog,
  organizationSettings,
  sandboxes,
  shell,
  userSettings,
}) => {
  const identity = makeRunIdentity()
  // Exercise reset, signup, and sign-in at the minimum supported password length.
  identity.password = crypto.randomUUID().slice(0, 8)
  const ownerEmail = `owner-${identity.runId}@example.com`
  const renamedOrganization = `${identity.organizationName} Renamed`
  const movedSlug = `${identity.organizationSlug}-moved`
  const modelProviderName = `Journey OpenAI ${identity.runId}`
  const journeyModelId = "gpt-6.1-sol"
  const journeyModelLabel = `${journeyModelId} (${modelProviderName})`

  await test.step("an operator configures an unconfigured deployment", async () => {
    await configure.open()
    await configure.signIn(operatorKey)
    await expect(configure.setupStatus()).toHaveText("Configuration required")

    if (!(await configure.isEnvironmentProvided("better_auth_secret"))) {
      await configure.generateSecret("better_auth_secret")
    }

    // New organizations copy this key into their OpenAI connection. The suite makes no model calls.
    await configure.setValue("default_openai_api_key", "sk-e2e-default-openai-key")
    // Points the deployment at the suite's mail sink, which every later email step depends on.
    await configure.setValue("smtp_port", String(mailboxSmtpPort))
    await configure.openSection("File storage")
    await configure.field("storage_provider").click()
    await page.getByRole("option", { name: "S3-compatible", exact: true }).click()
    await configure.setValue("s3_endpoint", "http://127.0.0.1:9000")
    await configure.setValue("s3_region", "us-east-1")
    await configure.setValue("s3_bucket", "e2e-files")
    await configure.setValue("s3_access_key_id", "e2e-access-key")
    await configure.setValue("s3_secret_access_key", "e2e-secret-key")
    await configure.testEmailConnection()
    await configure.save()
    await page.getByLabel("Owner email").fill(ownerEmail)
    await configure.inviteOwner()

    await expect(configure.setupStatus()).toBeHidden()
    await expect(
      configure.section("Owner onboarding").getByText("Invitation sent", { exact: true }),
    ).toBeVisible()
    await captureMilestone(page, "01-configure-complete")
    await configure.goToApp()
    const email = await waitForEmail(ownerEmail)
    const resetLink = emailLink(email, /\/api\/auth\/reset-password\//)
    expect(resetLink).toContain(platformUrl)
    await auth.resetPassword(resetLink, identity.password)
    await auth.signIn(ownerEmail, identity.password)
    await expect(shell.navigation).toBeVisible()
    await page.goto("/auth/sign-out")
  })

  await test.step("a visitor signs up and verifies their email address", async () => {
    await page.waitForURL(/\/auth\/sign-in/)
    await auth.open("sign-up")
    await expect(page.locator("#signup-password-requirements")).toHaveCount(0)
    await auth.signUp(identity)
    await page.waitForURL(/\/auth\/verify-email/)
    await captureMilestone(page, "02-verify-email-prompt")

    const verification = await waitForEmail(identity.email)
    expect(verification.subject).toMatch(/verif/i)
    const verificationLink = emailLink(verification, /\/api\/auth\/verify-email/)
    // Links are built from the configured base URL, so this catches a misconfigured deployment.
    expect(verificationLink).toContain(platformUrl)
    const originalUserId = decodeJwt(new URL(verificationLink).searchParams.get("token")!).userId
    expect(originalUserId).toEqual(expect.any(String))

    await auth.open("sign-up")
    await auth.signUp(identity)
    await page.waitForURL(/\/auth\/verify-email/)
    const resent = await waitForEmail(identity.email, {
      afterId: verification.id,
      subject: /verif/i,
    })
    const resentLink = emailLink(resent, /\/api\/auth\/verify-email/)
    expect(resentLink).toContain(platformUrl)
    expect(decodeJwt(new URL(resentLink).searchParams.get("token")!).userId).toBe(originalUserId)
    await auth.completeEmailVerification(resentLink)
  })

  await test.step("verification signs the new account in and asks it for an organization", async () => {
    await onboarding.expectVisible()
    // User-level pages drop the organization sidebar but keep the user's own menu.
    await expect(shell.navigation).toBeHidden()
    await expect(page.getByRole("button", { name: "Account", exact: true })).toBeVisible()
    await captureMilestone(page, "03-onboarding")
    await onboarding.createOrganization(identity.organizationName, identity.organizationSlug)
    await page.waitForURL(`**/${identity.organizationSlug}`)
    await expect(
      page.getByRole("heading", { name: "Add the assistant to your app", exact: true }),
    ).toBeVisible()
    await captureMilestone(page, "04-organization-setup")
  })

  await test.step("the owner adds a provider and enables a model before configuring agents", async () => {
    await shell.openSection("Models", "Models")
    await models.create({
      name: modelProviderName,
      modelId: journeyModelId,
      apiKey: "sk-browser-fixture-0000",
    })
    await captureMilestone(page, "04-model-provider")
    await shell.openSection("Dashboard", identity.organizationName)
    await captureMilestone(page, "04-dashboard")
  })

  await test.step("the owner sees every section and the setup customization links", async () => {
    for (const name of ["Connect model providers", "Connect MCP servers", "Invite teammates"])
      await expect(page.getByRole("link", { name: new RegExp(`^${name}`) })).toBeVisible()
    expect(await shell.visibleSections()).toEqual([
      "Dashboard",
      "Agents",
      "Models",
      "Sandboxes",
      "MCP servers",
      "Conversations",
      "Tenants",
      "Tenant users",
      "Usage Limits",
      "API Keys",
      "Members",
      "Settings",
    ])
  })

  await test.step("the owner adds an MCP server with safe headers and removes it", async () => {
    await shell.navigation.getByRole("link", { name: "MCP servers", exact: true }).click()
    await page.getByRole("button", { name: "Add MCP server", exact: true }).click()
    const form = page.getByRole("form", { name: "Add MCP server" })
    await form.getByLabel("Server URL").fill("https://mcp.example.com/mcp")
    await form
      .getByRole("combobox", { name: "Authentication", exact: true })
      .selectOption("static_headers")
    const headers = form.getByLabel("Header names, comma separated")
    await headers.fill("Cookie")
    await form.getByRole("button", { name: "Add MCP server", exact: true }).click()
    await expect(
      form.getByText("Use unique HTTP header names. Cookies, routing and MCP headers are reserved"),
    ).toBeVisible()
    await headers.fill("Authorization")
    await form.getByRole("button", { name: "Add MCP server", exact: true }).click()
    const server = page.getByRole("article").filter({ hasText: "https://mcp.example.com/mcp" })
    await expect(server).toBeVisible()
    await server.getByRole("button", { name: "Remove server: mcp.example.com" }).click()
    await server
      .getByRole("group", { name: "Remove server?" })
      .getByRole("button", { name: "Remove server", exact: true })
      .click()
    await expect(server).toHaveCount(0)
  })

  await test.step("the owner edits the starter agent and adds a second one", async () => {
    await shell.openSection("Agents", "Agents")
    const starterAgent = `${identity.organizationName} Assistant`
    await expect(agents.cards()).toHaveCount(1)

    await agents.openAgent(starterAgent)
    await expect(agents.publicId()).toHaveText(/^agent_[0-9a-f-]{36}_[0-9a-f-]{36}$/)
    await expect(agents.defaultBadge()).toBeVisible()
    // The organization starts with the deployment's OpenAI connection and its model assigned.
    await expect(
      page.getByRole("checkbox", { name: "GPT-6 Luna (OpenAI)", exact: true }),
    ).toBeChecked()
    await agents.fillForm({
      name: starterAgent,
      systemPrompt: "You answer questions about this end-to-end run and nothing else.",
      models: [journeyModelLabel],
    })
    await agents.saveChanges()

    await shell.openSection("Agents", "Agents")
    await agents.startCreate()
    await expect(page.getByRole("combobox", { name: "Sandbox connection" })).toContainText(
      "Browser JavaScript",
    )
    await agents.fillForm({
      name: `Support agent ${identity.runId}`,
      systemPrompt: "You are a support assistant created by the end-to-end suite.",
      attachmentsEnabled: false,
      models: [journeyModelLabel],
    })
    await agents.submitCreate()
    await agents.setAsDefault()
    await captureMilestone(page, "05-agent-detail")

    await shell.openSection("Agents", "Agents")
    await expect(agents.cards()).toHaveCount(2)
  })

  await test.step("the owner reviews the sandbox providers page", async () => {
    await shell.openSection("Sandboxes", "Sandboxes")
    await expect(sandboxes.card("Browser JavaScript")).toBeVisible()
    await sandboxes.startCreate()
    await expect(page.locator("#sandbox-provider-type")).toContainText("Browser JavaScript")
    await captureMilestone(page, "06-sandboxes")
  })

  await test.step("the owner issues API keys and revokes all but the last", async () => {
    await shell.openSection("API Keys", "API keys")
    const keyName = `Journey key ${identity.runId}`
    const lastKeyName = `Journey last key ${identity.runId}`
    const credential = await apiKeys.createKey(keyName)
    // The one-time credential is assembled from database IDs: key_<organization>_<id>_<secret>.
    expect(credential).toMatch(/^key_[0-9a-f-]{36}_[0-9a-f-]{36}_abo_[A-Za-z0-9]+$/)
    await apiKeys.createKey(lastKeyName)
    await captureMilestone(page, "07-api-keys")
    await apiKeys.deleteKey(keyName)
    // An organization must keep one key, so the UI disables deleting the last.
    await expect(apiKeys.deleteButton(lastKeyName)).toBeDisabled()
  })

  await test.step("the owner invites a member, which sends a real invitation email", async () => {
    await shell.openSection("Members", "Members")
    await expect(members.memberRow(identity.email)).toBeVisible()

    await members.invite(identity.inviteeEmail)
    const invitation = await waitForEmail(identity.inviteeEmail)
    expect(invitation.subject).toContain(identity.organizationName)
    expect(emailLink(invitation, /accept-invitation/)).toContain(`${platformUrl}/auth/`)
    await captureMilestone(page, "08-members")

    await members.cancelInvitation(identity.inviteeEmail)
  })

  await test.step("the owner renames the organization and moves its slug", async () => {
    await shell.openSection("Settings", "Organization settings")
    await organizationSettings.rename(renamedOrganization)
    await expect(shell.organizationSwitcher(renamedOrganization)).toBeVisible()
    await organizationSettings.changeSlug(movedSlug)
    await captureMilestone(page, "09-organization-settings")
  })

  await test.step("the owner updates their own account and reviews security settings", async () => {
    await shell.openUserMenuItem(/^account$/i, "Account settings")
    await expect(shell.navigation).toBeHidden()
    await userSettings.setDisplayName(`${identity.name} Updated`)
    await captureMilestone(page, "10-account-settings")

    await userSettings.openSecurity()
    await expect(userSettings.changePasswordCard()).toBeVisible()
    await expect(userSettings.activeSessionsCard()).toBeVisible()
  })

  await test.step("the owner creates a second organization and switches between them", async () => {
    await page.goto(`/${movedSlug}`)
    await shell.openCreateOrganization(renamedOrganization)
    await organizationDialog.create(
      identity.secondOrganizationName,
      identity.secondOrganizationSlug,
    )
    await page.waitForURL(`**/${identity.secondOrganizationSlug}`)

    await shell.switchOrganization(identity.secondOrganizationName, renamedOrganization)
    await page.waitForURL(`**/${movedSlug}`)

    await page.goto("/organizations")
    await expect(page.getByRole("heading", { level: 1, name: "Organizations" })).toBeVisible()
    await expect(page.getByText(identity.secondOrganizationName)).toBeVisible()
    await expect(shell.navigation).toBeHidden()
    await captureMilestone(page, "11-organizations")
  })

  await test.step("the public documentation renders", async () => {
    await page.goto("/docs")
    await expect(page.getByRole("heading", { level: 1, name: "Documentation" })).toBeVisible()
    await page.getByRole("link").filter({ hasText: /sdk/i }).first().click()
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible()
    await captureMilestone(page, "12-docs")
  })

  await test.step("signing out and back in returns the owner to their dashboard", async () => {
    await page.goto(`/${movedSlug}`)
    await shell.signOut()

    await auth.signIn(identity.email, identity.password)
    await page.waitForURL(`**/${movedSlug}`)
    await expect(page.getByRole("heading", { level: 1, name: renamedOrganization })).toBeVisible()
    await captureMilestone(page, "13-signed-back-in")
  })

  await test.step("the run records its baseline for the feature specs", async () => {
    writeBaseline({
      email: identity.email,
      password: identity.password,
      organizationName: renamedOrganization,
      organizationSlug: movedSlug,
    })
    await page.context().storageState({ path: baselineStatePath })
  })
})
