import { render } from "preact";
import { App } from "./App.tsx";
import { QueryScheduler } from "./state/scheduler.ts";
import { MonitorStore } from "./state/store.ts";
import { HttpSidecarTransport } from "./transport/HttpSidecarTransport.ts";
import { McpAppTransport } from "./transport/McpAppTransport.ts";

const root = document.getElementById("root");
if (root) {
  const modeMeta = document.querySelector('meta[name="agent-bridge-mode"]')?.getAttribute("content");
  const transport = modeMeta === "web-observe" ? new HttpSidecarTransport() : new McpAppTransport("1.15.0");
  const store = new MonitorStore();
  const scheduler = new QueryScheduler(transport, store);
  render(<App store={store} scheduler={scheduler} transport={transport} hostBridge={transport} />, root);
}
