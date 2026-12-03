import { createServer } from "vite";

// Don't leave a listener behind if the dev launcher is closed during startup.
process.once("disconnect", () => process.exit(0));

const configuredPort = process.env.CRAFT_VITE_PORT;
const server = await createServer({
  configFile: "apps/electron/vite.config.ts",
  server: {
    port: configuredPort ? Number(configuredPort) : 5173,
    strictPort: Boolean(configuredPort),
  },
});
await server.listen();
server.printUrls();

const localUrl = server.resolvedUrls?.local[0];
if (!localUrl) throw new Error("Vite did not provide a local development URL");
process.send(new URL(localUrl).origin);
