// What only the Node side (the runner) uses from the rest of the repository: the proxy's control
// client, the token route and the admin client. They are plain Node files with `.ts` imports, so
// they are imported by relative path. The browser host never imports this file.

export { createProxyControl } from "../../test-proxy/src/control.ts";
export { handleTokenRequest } from "../../../tools/server/token-server.ts";
export { adminClientFromEnv, createAdminClient } from "../../../tools/server/admin.ts";
export type { AdminClient, TokenResult } from "../../../tools/server/admin.ts";
