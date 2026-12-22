# Sandbox

Give an agent a [sandbox provider](/docs/dashboard/sandboxes#add-and-verify-a-provider) to run code and publish files. No SDK integration changes are required. Each workspace is scoped to the agent, conversation, and tenant user.

Browser JavaScript runs QuickJS with no server sandbox credentials. It loads on first use and is cached across chats. Scripts can use `files.*` for workspace files, `tools.call()` for approved tools, `xlsx` for spreadsheets, and `fflate` with `@xmldom/xmldom` for Word and PowerPoint. Scripts can read the original uploads and write copies elsewhere in the workspace. Stop or reload clears workspace files. Publish files to keep them in chat history.

Use HTTPS or localhost for browser execution. If the sandbox cannot start, check the browser console. The isolated frame needs an inline bootstrap, a blob worker and WebAssembly compilation. If your site policy blocks these, choose a server sandbox.

File libraries load only when a script imports them. Use `sql.js` for SQLite queries and `hyparquet` for Parquet files with Snappy or no compression. Use a server sandbox for larger files, a shell, native programs or package installs.

Ask **"Create a small CSV and give me a download."** Check the command exit code and download the published result.

## In the chat

- Files the user attaches are written to `uploads/` in the sandbox, so the agent can analyze a spreadsheet with real code. See [Attachments](./attachments.md).
- Server sandbox text file reads support pages of up to 2,000 lines. The agent can request the next page without loading the whole file into model context.
- Each sandbox step is a transcript row: a file write expands to the file, a command to its output.
- Generated images (PNG, JPEG, GIF, WebP) the agent publishes render inline, with a download button.
- Any other published file appears as a download row. Downloads use your token and current conversation permissions. Published files survive sandbox shutdown.

## The sandbox panel

The transcript shows sandbox steps by default. Enable the optional panel to collect files and command history in one place:

```tsx
<AstralBeamChat sandboxPanel />
```

**Files** collects recorded file writes, while **Log** lists commands, exit codes, and durations. Long writes can be truncated, so publish an artifact to retain the complete file.

## Limits

- File and command output shown in the chat is bounded for model context.
- Published artifacts are capped at 10 MiB and served with content-sniffed types. See [Security model](./security.md).
- Workspaces can disappear after idle cleanup, eviction, restart, or routing to another replica. Published files remain available through the saved conversation.
