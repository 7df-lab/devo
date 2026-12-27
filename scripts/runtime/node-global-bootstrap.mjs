import { register } from "node:module";

register(new URL("./node-global-loader.mjs", import.meta.url), import.meta.url);
