interface BrowserSandboxFrameOptions {
  channel: string
  source: string
  initialize: Record<string, unknown>
}

// Serialized into an opaque-origin frame, so its dependencies must remain inside this function.
function browserSandboxFrame(options: BrowserSandboxFrameOptions) {
  const send = (data: unknown) => parent.postMessage({ channel: options.channel, data }, "*")
  send({ type: "booting" })
  try {
    const url = URL.createObjectURL(new Blob([options.source], { type: "text/javascript" }))
    // Use module workers once opaque-origin blob loading is fixed. Dynamic module imports work here.
    // https://issues.chromium.org/issues/40067939
    const worker = new Worker(url)
    URL.revokeObjectURL(url)
    worker.onmessage = (event: MessageEvent) => send(event.data)
    worker.postMessage(options.initialize)
    worker.onerror = () => send({ type: "failure" })
    addEventListener("message", (event: MessageEvent<{ channel?: unknown; data?: unknown }>) => {
      if (event.source === parent && event.data?.channel === options.channel)
        worker.postMessage(event.data.data)
    })
  } catch {
    send({ type: "failure" })
  }
}

export function browserSandboxFrameSource(options: BrowserSandboxFrameOptions) {
  const configuration = JSON.stringify(options).replaceAll("<", "\\u003c")
  const policy =
    "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:; " +
    "connect-src 'none'; worker-src blob:; base-uri 'none'; form-action 'none'"
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><script>(${browserSandboxFrame.toString()})(${configuration})</script>`
}
