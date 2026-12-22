import { expect, it } from "vitest"
import {
  createBrowserWorkspace,
  operateBrowserWorkspaceFile,
  readBrowserWorkspaceFile,
  writeBrowserWorkspaceFile,
} from "./browser-runtime-files.ts"

it("confines paths and copies binary bytes on input and output", () => {
  const workspace = createBrowserWorkspace()
  const bytes = new Uint8Array([0, 255])
  const write = (path: string) => writeBrowserWorkspaceFile({ workspace, path, bytes })
  write("dir/./other/../f")
  bytes.fill(9)
  const read = () => readBrowserWorkspaceFile({ workspace, path: "/workspace/dir/f" })
  read().fill(7)
  expect(read()).toEqual(new Uint8Array([0, 255]))
  for (const path of ["../x", "/workspace/../workspace/x", "bad\\path", "bad\0path"])
    expect(() => write(path)).toThrow()
  expect(operateBrowserWorkspaceFile({ workspace, operation: "list", path: "dir" })).toEqual(["f"])
})

it("enforces limits atomically and releases quota after deleting a subtree", () => {
  const workspace = createBrowserWorkspace({ maxFileBytes: 4, maxWorkspaceBytes: 5, maxFiles: 3 })
  const write = (path: string, length: number) =>
    writeBrowserWorkspaceFile({ workspace, path, bytes: new Uint8Array(length) })
  const operate = (operation: string, path: string, to?: string) =>
    operateBrowserWorkspaceFile({ workspace, operation, path, to })
  write("dir/file", 4)
  write("remaining", 1)
  expect(() => write("remaining", 5)).toThrow("file limit")
  expect(() => write("remaining", 2)).toThrow("workspace byte limit")
  expect(() => write("partial/file", 0)).toThrow("entry limit")
  expect(() => operate("rename", "dir", "dir/inside")).toThrow()
  expect(operate("list", ".")).toEqual(["dir/", "remaining"])
  operate("rename", "dir", "moved")
  expect(operate("read", "moved/file")).toHaveLength(4)
  operate("remove", "moved")
  write("replacement", 4)
})
