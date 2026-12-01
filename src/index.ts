import { runStdioServer } from "./stdio-server.js";
import { createMobileService } from "./service-factory.js";
import { createMobileUseServer } from "./tools.js";

runStdioServer(
  () => createMobileService(),
  (service) => createMobileUseServer(service),
);
