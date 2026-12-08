import { StyleSheet } from "react-native";
import type { TestInstance } from "test-renderer";

/** The flattened style of a host element. */
export function styleOf(element: TestInstance): Record<string, unknown> {
  return (StyleSheet.flatten(element.props["style"]) ?? {}) as Record<string, unknown>;
}

/** The closest element, from `element` up, that has the prop: where a touch handler or an event listener lives. */
export function up(element: TestInstance, prop: string): TestInstance {
  let at: TestInstance | null = element;
  while (at !== null && !(prop in at.props)) at = at.parent;
  if (at === null) throw new Error(`No element above has ${prop}`);
  return at;
}

/** The rooms' `me`-less permissions used by composer tests. */
export function sendPermission(send: boolean) {
  return { permissions: { send, react: true, hideMessage: true, hideRoom: true, mute: true, archive: true, leave: true, removeMember: false } };
}
