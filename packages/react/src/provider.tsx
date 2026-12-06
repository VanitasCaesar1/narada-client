import { createContext, createElement, useContext } from "react";
import type { ReactElement, ReactNode } from "react";
import type { Client } from "@narada/core";

const ClientContext = createContext<Client | undefined>(undefined);
ClientContext.displayName = "NaradaClient";

export interface NaradaProviderProps {
  client: Client;
  children?: ReactNode;
}

/**
 * Makes `client` available to the hooks below it. The provider does not start or stop the client:
 * the app owns its lifecycle (`start()` is async and can fail, and a React effect that started and
 * stopped it would do both twice under StrictMode).
 */
export function NaradaProvider(props: NaradaProviderProps): ReactElement {
  return createElement(ClientContext.Provider, { value: props.client }, props.children);
}

/** The client of the nearest `NaradaProvider`, for actions the other hooks do not cover (`inspect()`, `logout()`). */
export function useClient(): Client {
  const client = useContext(ClientContext);
  if (client === undefined) throw new Error("Narada hooks need a <NaradaProvider client={...}> above them.");
  return client;
}
