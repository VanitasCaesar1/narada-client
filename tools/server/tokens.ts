// Mints user tokens through the admin API (`POST /admin/v1/tokens`), which the test server allows
// with NARADA_ADMIN_TOKEN_MINT (set in the server's compose.yaml). Every host's `getToken` calls the
// token server (token-server.ts) instead of this module, so the admin key stays out of the hosts.

import { adminClientFromEnv } from "./admin.ts";
import type { AdminClient, TokenResult } from "./admin.ts";

export type { TokenResult } from "./admin.ts";

let shared: AdminClient | undefined;

/** Mints a token for `subject` (the user is created by the first room membership, not here). */
export function mintToken(subject: string, client: AdminClient = (shared ??= adminClientFromEnv())): Promise<TokenResult> {
  return client.mintToken(subject);
}
