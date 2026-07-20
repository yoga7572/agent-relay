import { serve } from "@hono/node-server";
import { createApp } from "./dist/src.js";

const app = createApp({ appServer: null });
serve({ fetch: app.fetch, port: 7391 }, () => console.log("ready"));
