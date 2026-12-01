import { getBasePath } from "@/lib/base-path";

/**
 * Where the app answers its own REST API. The MCP tools call it the way a
 * script would, so they need the address the server listens on, not the
 * public one: behind a reverse proxy or a tunnel that one may not be
 * reachable from the server itself.
 *
 * The node adapter listens on HOST and PORT (the Docker image sets
 * 0.0.0.0:4321). A wildcard host (0.0.0.0, ::, *) is reached through loopback.
 * MCP_INTERNAL_URL overrides all of it for setups that differ.
 */
export function internalApiBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const override = env.MCP_INTERNAL_URL?.trim();
  if (override) return override.replace(/\/+$/, "");

  const port = env.PORT?.trim() || "4321";
  const host = env.HOST?.trim() || "localhost";
  let hostname: string;
  // Every wildcard is reached at 127.0.0.1. A container's loopback keeps it
  // even on a network with no IPv4, while ::1 is gone when IPv6 is turned off,
  // and "::" and "*" still answer on 127.0.0.1 then, because Bun listens on
  // both families (#605). Only a kernel set to bindv6only=1 makes "::" IPv6
  // only; MCP_INTERNAL_URL covers that.
  if (host === "0.0.0.0" || host === "*" || host === "::" || host === "[::]") hostname = "127.0.0.1";
  else if (host.includes(":") && !host.startsWith("[")) hostname = `[${host}]`;
  else hostname = host;

  const basePath = getBasePath();
  return `http://${hostname}:${port}${basePath === "/" ? "" : basePath}`;
}
