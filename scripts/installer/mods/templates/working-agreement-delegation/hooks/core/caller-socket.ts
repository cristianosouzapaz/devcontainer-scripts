import type { EnginePort } from './engine-port'

/**
 * Reads the calling session's own herdr socket, which the typing guard's probe exemption never reaches: herdr as the kit's terminal
 * multiplexer, never as the unit host.
 * @param port - The engine calls.
 * @returns The socket path, or undefined when the session runs in no herdr.
 */
export async function readCallerSocket(port: EnginePort): Promise<string | undefined> {
  return (await port.readHerdrEnv()).socketPath
}
