import { execFile } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class PodmanImageMissing extends Error {}

const SCOPE_ARGS = ["--user", "--scope", "--quiet", "--collect", "--"];

async function execute(file: string, args: string[], input?: string): Promise<string> {
  const command = execFileAsync(file, args, {
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  // An early child exit can close the pipe; execFile reports the command failure.
  if (input !== undefined) command.child.stdin?.on("error", () => {}).end(input);
  return (await command).stdout;
}

export class Podman {
  private scopeSupport?: Promise<boolean>;

  constructor(private readonly executable: string) {}

  run(args: string[], input?: string): Promise<string> {
    return execute(this.executable, args, input);
  }

  /** Use a separate systemd scope, or stopping the gateway's service also kills the container's port forwarding. */
  async runDetached(args: string[]): Promise<void> {
    const runArgs = ["run", "--detach", ...args];
    if (await this.canUseScope()) await execute("systemd-run", [...SCOPE_ARGS, this.executable, ...runArgs]);
    else await this.run(runArgs);
  }

  private async canUseScope(): Promise<boolean> {
    if (!process.env.INVOCATION_ID) return false; // Not started by systemd.
    return this.scopeSupport ??= execute("systemd-run", [...SCOPE_ARGS, "true"]).then(() => true, (error: unknown) => {
      console.warn("Could not create a systemd scope; containers may not survive a gateway restart:", error);
      return false;
    });
  }

  async exists(name: string): Promise<boolean> {
    try {
      await this.run(["container", "exists", name]);
      return true;
    } catch {
      return false;
    }
  }

  async running(name: string): Promise<boolean> {
    try {
      return (await this.run(["inspect", "--format", "{{.State.Running}}", name])).trim() === "true";
    } catch {
      return false;
    }
  }

  async imageId(image: string): Promise<string> {
    const result = await this.run(["image", "inspect", "--format", "{{.Id}}", image]).catch(async (error: unknown) => {
      // Inspect uses the same exit code for an absent image and other Podman errors.
      const missing = await this.run(["image", "exists", image]).then(
        () => false, (error: unknown) => error instanceof Error && "code" in error && error.code === 1,
      );
      if (missing) throw new PodmanImageMissing(`Podman image ${image} is not installed.`, { cause: error });
      throw error;
    });
    const id = result.trim();
    if (!id) throw new Error(`Podman did not return an image ID for ${image}.`);
    return id;
  }

  async matchesImageId(name: string, imageId: string, configHash: string): Promise<boolean> {
    const [containerImage, containerConfigHash] = await Promise.all([
      this.run(["inspect", "--format", "{{.Image}}", name]),
      this.run(["inspect", "--format", '{{ index .Config.Labels "io.tandoor.config-hash" }}', name]),
    ]);
    return containerImage.trim() === imageId && containerConfigHash.trim() === configHash;
  }

  async matches(name: string, image: string, configHash: string): Promise<boolean> {
    return this.matchesImageId(name, await this.imageId(image), configHash);
  }

  /** Podman can report a container as running after its port forwarding has died. */
  async portIsOpen(name: string, containerPort: string): Promise<boolean> {
    const socket = connect(await this.hostPort(name, containerPort), "127.0.0.1");
    try {
      await once(socket, "connect", { signal: AbortSignal.timeout(1_000) });
      return true;
    } catch (error) {
      // A timeout may only mean that the host is busy.
      return (error as NodeJS.ErrnoException).code !== "ECONNREFUSED";
    } finally {
      socket.destroy();
    }
  }

  async hostPort(name: string, containerPort: string): Promise<number> {
    const result = await this.run(["port", name, containerPort]);
    const match = result.match(/127\.0\.0\.1:(\d+)/);
    if (!match) throw new Error(`Podman did not publish ${name}:${containerPort} on host loopback.`);
    return Number(match[1]);
  }
}
