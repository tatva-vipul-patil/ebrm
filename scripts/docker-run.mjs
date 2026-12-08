// Cross-platform helper for the Docker-backed npm scripts (works from PowerShell, cmd and bash:
// no reliance on $PWD). Throws when the docker command fails.
import { spawnSync } from "node:child_process";

export function run(args) {
  console.log(`> docker ${args.join(" ")}`);
  const r = spawnSync("docker", args, { stdio: "inherit" });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`docker ${args[0]} exited with ${r.status}`);
}
