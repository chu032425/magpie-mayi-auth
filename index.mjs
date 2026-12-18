import { createPlugin } from "./src/plugin.mjs";

export const AntdigitalMaasPlugin = async (input = {}, options = {}) =>
  createPlugin(input, options);

export const _internal = {
  createPlugin,
};
