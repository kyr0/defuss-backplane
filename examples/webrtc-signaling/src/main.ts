/** VERIFIED: tests/server.test.ts runs it and sees exit 0 after SIGTERM. The service entry: reads the environment,
 * starts, logs one line per event and stops on SIGTERM or SIGINT. */
import { settings, startServer } from "./server.ts";

const log = (level: string, message: string) => console.log(new Date().toISOString() + " " + level + " " + message);
try {
  const s = settings(process.env);
  const server = await startServer(s);
  log("INFO", `listening ${server.url} tenant=${s.tenant} password=${s.serverPassword ? "set" : "none"}`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log("INFO", "stopping");
    await server.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} catch (error) {
  log("ERROR", (error as Error).message);
  process.exit(1);
}
