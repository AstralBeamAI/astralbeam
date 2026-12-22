import { dockerSandbox, type DockerSandboxConfig } from "@tanstack/ai-sandbox-docker"
import Dockerode from "dockerode"
import { assertDockerTransportSupported, SandboxConnection, dockerAvailable } from "./checks.ts"

export class DockerSandbox extends SandboxConnection {
  constructor(config: DockerSandboxConfig) {
    super(() => {
      assertDockerTransportSupported(config.dockerodeOptions?.protocol)
      return dockerSandbox(config)
    })
  }

  static override available(): Promise<boolean> {
    return dockerAvailable()
  }

  static async prepareImage(image: string): Promise<void> {
    assertDockerTransportSupported()
    const docker = new Dockerode()
    try {
      await docker.getImage(image).inspect()
      return
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error
    }
    const stream = await docker.pull(image)
    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(stream, (error) => (error ? reject(error) : resolve()))
    })
  }
}
