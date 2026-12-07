/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The Narada server the app talks to. Default `http://localhost:4100`, the test proxy in front of the test server. */
  readonly VITE_NARADA_URL?: string;
}
