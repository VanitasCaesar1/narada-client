// The test proxy's rules and its control interface (see the design, "Testing the correctness
// checks" → Proxy and setups). `@narada/test-proxy` implements them; the socket suite and the
// scenarios drive it through `ProxyControl`.

export type Match = { method?: string; path: string }; // path is a prefix
export type Rule =
  | { type: "drop_response"; match: Match }
  | { type: "hold_events"; roomId: string } // released by removing the rule; held frames are dropped
  | { type: "cut"; code?: number } // closes every connection; with no code, no close frame (1006)
  | { type: "delay"; match: Match; ms: number }
  | { type: "respond"; match: Match; status: number; body: unknown }
  | { type: "fail_ticket"; code: string } // answers the next ticket call with the catalog status and error body for `code`
  | { type: "refuse_upgrade" }
  | { type: "inject_binary" }; // sends one binary frame to each open client socket
export interface ProxyControl {
  add(rule: Rule): Promise<string>; // rule id
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
  stats(): Promise<{ upgrades: number }>; // used by the scenarios' "socket went through the proxy" self-check
}
