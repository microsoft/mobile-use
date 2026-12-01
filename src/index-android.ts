import { AdbClient } from "./adb.js";
import { MobileUseService } from "./device-session.js";
import { runStdioServer } from "./stdio-server.js";
import { createAndroidMobileUseServer } from "./tools-android.js";

runStdioServer(
  () => new MobileUseService(new AdbClient()),
  (service) => createAndroidMobileUseServer(service),
);
