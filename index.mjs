import { activatePlugin } from "./dist/plugin.mjs";

const revision = Symbol("model-pulse-module");

export default {
  id: "model-pulse",
  server: async (_input, options) => {
    // Non-blocking activation: MagPie spawns the new plugin-host before sending
    // stdin EOF to the old host, so awaiting port bind here would deadlock reload.
    activatePlugin({ revision, options });
    return {};
  },
};
