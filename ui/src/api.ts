import { installAgentNativeConsumer } from "./agent-native";
import { api, native, nativeAvailable } from "./api/client";
import { getClientContext } from "./client-context";

export * from "./api/index";

installAgentNativeConsumer({
  api,
  native,
  nativeAvailable,
  getContext: getClientContext,
});
