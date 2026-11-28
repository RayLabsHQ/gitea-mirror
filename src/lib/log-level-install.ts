/**
 * Imported first by the middleware and the startup scripts, so the console is
 * filtered by LOG_LEVEL before anything else logs (#603). Not under bun test,
 * where the tests own the console.
 */
import { installLogLevel } from "./log-level";

if (process.env.NODE_ENV !== "test") {
  installLogLevel();
}
