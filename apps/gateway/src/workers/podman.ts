import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class PodmanImageMissing extends Error {}

export class Podman {
  constructor(private readonly executable: string) {}

  async run(args: string[], input?: string): Promise<string> {
    const command = execFileAsync(this.executable, args, {
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    // An early child exit can close the pipe; execFile reports the command failure.
    if (input !== undefined) command.child.stdin?.on("error", () => {}).end(input);
    return (await command).stdout;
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

  async hostPort(name: string, containerPort: string): Promise<number> {
    const result = await this.run(["port", name, containerPort]);
    const match = result.match(/127\.0\.0\.1:(\d+)/);
    if (!match) throw new Error(`Podman did not publish ${name}:${containerPort} on host loopback.`);
    return Number(match[1]);
  }
}
