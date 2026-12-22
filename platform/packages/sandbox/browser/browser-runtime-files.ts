const resourceBounds = [
  ["timeoutMs", 30_000, 120_000],
  ["maxOutputCharacters", 40_000, 1_000_000],
  ["maxFileBytes", 16 * 1024 * 1024, 16 * 1024 * 1024],
  ["memoryLimit", 32 * 1024 * 1024, 256 * 1024 * 1024],
  ["maxStackSize", 256 * 1024, 512 * 1024],
  ["maxResultCharacters", 200_000, 1_000_000],
  ["maxWorkspaceBytes", 32 * 1024 * 1024, 64 * 1024 * 1024],
  ["maxFiles", 1_000, 1_000],
  ["maxToolCalls", 100, 1_000],
] as const

export type BrowserResourceLimits = Record<(typeof resourceBounds)[number][0], number>

export function browserResourceLimits(overrides: Partial<BrowserResourceLimits>) {
  return Object.fromEntries(
    resourceBounds.map(([name, fallback, maximum]) => {
      const value = overrides[name] ?? fallback
      if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
        throw new Error("Invalid browser sandbox resource limit")
      return [name, value]
    }),
  ) as BrowserResourceLimits
}

export interface BrowserWorkspaceEntry {
  name: string
  type: "file" | "directory"
  size: number
}

export interface BrowserWorkspace {
  maxFileBytes: number
  maxWorkspaceBytes: number
  maxFiles: number
  entries: Map<string, Uint8Array | null>
  byteSize: number
}

interface BrowserWorkspaceFileOptions {
  workspace: BrowserWorkspace
  path: string
}

export function createBrowserWorkspace(
  limits: Omit<BrowserWorkspace, "entries" | "byteSize"> = browserResourceLimits({}),
): BrowserWorkspace {
  return { ...limits, entries: new Map(), byteSize: 0 }
}

const maxPathLength = 4096

export function browserSandboxPath(path: string) {
  if (!path || path.length > maxPathLength || !path.isWellFormed() || /[\0\\]/u.test(path))
    throw new Error("Invalid browser workspace path")
  if (path.startsWith("/") && path !== "/workspace" && !path.startsWith("/workspace/"))
    throw new Error("The path must be inside /workspace")
  const relative = path.startsWith("/") ? path.slice("/workspace".length) : path
  const parts: string[] = []
  for (const part of relative.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (!parts.length) throw new Error("The path must be inside /workspace")
      parts.pop()
    } else parts.push(part)
  }
  const resolved = ["/workspace", ...parts].join("/")
  if (resolved.length > maxPathLength) throw new Error("Invalid browser workspace path")
  return resolved
}

const parentDirectory = (path: string) => path.slice(0, path.lastIndexOf("/"))
const lookup = (workspace: BrowserWorkspace, path: string) =>
  path === "/workspace" ? null : workspace.entries.get(path)

export function writeBrowserWorkspaceFile({
  workspace,
  path: raw,
  bytes,
}: BrowserWorkspaceFileOptions & { bytes: Uint8Array | null }) {
  const path = browserSandboxPath(raw)
  const previous = lookup(workspace, path)
  if (previous === null && !bytes) return
  if (previous !== undefined && (!previous || !bytes))
    throw new Error("Cannot replace a different workspace entry type")
  const size = bytes?.byteLength ?? 0
  if (size > workspace.maxFileBytes) throw new Error("Browser file limit exceeded")
  const byteSize = workspace.byteSize - (previous?.byteLength ?? 0) + size
  if (byteSize > workspace.maxWorkspaceBytes)
    throw new Error("Browser workspace byte limit exceeded")
  const parents: string[] = []
  for (let dir = parentDirectory(path); dir !== "/workspace"; dir = parentDirectory(dir)) {
    const entry = workspace.entries.get(dir)
    if (entry === null) break
    if (entry) throw new Error("A workspace file cannot be used as a directory")
    parents.push(dir)
  }
  if (workspace.entries.size + parents.length + (previous ? 0 : 1) > workspace.maxFiles)
    throw new Error("Browser workspace entry limit exceeded")
  const copy = bytes && new Uint8Array(bytes)
  for (const dir of parents) workspace.entries.set(dir, null)
  workspace.entries.set(path, copy)
  workspace.byteSize = byteSize
}

export function readBrowserWorkspaceFile({ workspace, path }: BrowserWorkspaceFileOptions) {
  const bytes = lookup(workspace, browserSandboxPath(path))
  if (!bytes) throw new Error("Workspace file not found")
  return new Uint8Array(bytes)
}

export function listBrowserWorkspaceFiles({
  workspace,
  path,
}: BrowserWorkspaceFileOptions): BrowserWorkspaceEntry[] {
  path = browserSandboxPath(path)
  if (lookup(workspace, path) !== null) throw new Error("Workspace directory not found")
  const result: BrowserWorkspaceEntry[] = []
  for (const [entry, bytes] of workspace.entries) {
    if (parentDirectory(entry) !== path) continue
    result.push({
      name: entry.slice(path.length + 1),
      type: bytes ? "file" : "directory",
      size: bytes?.byteLength ?? 0,
    })
  }
  return result.sort((left, right) => left.name.localeCompare(right.name))
}

export interface BrowserFileRequest {
  operation: string
  path: string
  to?: string | undefined
  bytes?: Uint8Array
}

export function operateBrowserWorkspaceFile(
  options: BrowserFileRequest & { workspace: BrowserWorkspace },
) {
  const { workspace, operation, bytes } = options
  if (operation === "read") return readBrowserWorkspaceFile(options)
  if (operation === "write" && bytes instanceof Uint8Array)
    return writeBrowserWorkspaceFile({ ...options, bytes })
  if (operation === "mkdir") return writeBrowserWorkspaceFile({ ...options, bytes: null })
  if (operation === "list")
    return listBrowserWorkspaceFiles(options).map(({ name, type }) =>
      type === "directory" ? name + "/" : name,
    )
  const path = browserSandboxPath(options.path)
  const entry = lookup(workspace, path)
  if (operation === "exists") return entry !== undefined
  if (path === "/workspace" || entry === undefined)
    throw new Error("Expected a non-root workspace entry")
  if (operation !== "remove" && operation !== "rename")
    throw new Error("Unsupported browser workspace operation")
  const entries = workspace.entries
  const subtree = [...entries].filter(([key]) => key === path || key.startsWith(path + "/"))
  if (operation === "rename") {
    const target = browserSandboxPath(options.to ?? "")
    if (target === path) return
    if (target.startsWith(path + "/") || lookup(workspace, parentDirectory(target)) !== null)
      throw new Error("Invalid workspace destination")
    const existing = entries.get(target)
    if (existing !== undefined && (existing === null) !== (entry === null))
      throw new Error("Cannot replace a different workspace entry type")
    if (existing === null && listBrowserWorkspaceFiles({ workspace, path: target }).length)
      throw new Error("Cannot replace a nonempty workspace directory")
    if (subtree.some(([key]) => target.length + key.length - path.length > maxPathLength))
      throw new Error("Invalid browser workspace path")
    workspace.byteSize -= existing?.byteLength ?? 0
    for (const [key, bytes] of subtree) entries.set(target + key.slice(path.length), bytes)
  }
  for (const [key, bytes] of subtree) {
    entries.delete(key)
    if (operation === "remove") workspace.byteSize -= bytes?.byteLength ?? 0
  }
  return undefined
}
