/** The Narada server. The test stack's server tells clients to open sockets on the proxy (port 4100), so the app starts there too. */
export const SERVER_URL: string = import.meta.env.VITE_NARADA_URL ?? "http://localhost:4100";
