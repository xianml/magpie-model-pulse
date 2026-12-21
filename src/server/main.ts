import { startModelPulseServer } from "./server.ts";

const port = Number(process.env.MODEL_PULSE_PORT || 3498);
const started = await startModelPulseServer({ port });
console.log(`ModelPulse standalone server listening on http://127.0.0.1:${started.port}`);

const shutdown = async () => {
  await started.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
