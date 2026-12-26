import { render } from "preact";
import { App } from "./App.tsx";
import { QueryScheduler } from "./state/scheduler.ts";
import { MonitorStore } from "./state/store.ts";
import { McpAppTransport } from "./transport/McpAppTransport.ts";

const root = document.getElementById("root");
if (root) {
  const transport = new McpAppTransport("1.12.1");
  const store = new MonitorStore();
  const scheduler = new QueryScheduler(transport, store);
  render(<App store={store} scheduler={scheduler} transport={transport} hostBridge={transport} />, root);
}
