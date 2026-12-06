import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  AttachmentSnapshot,
  ConnectionState,
  InboxSnapshot,
  Member,
  Message,
  PresenceIntent,
  PresenceSnapshot,
  RoomPermissions,
  RoomView,
  Sender,
  Subscribable,
} from "@narada/core";
import { useClient } from "./provider";

export { useClient } from "./provider";

/** The current value of a live query, re-rendering when it changes. A query's `get()` is stable between changes. */
function useQuery<T>(source: Subscribable<T>): T {
  const subscribe = useCallback((notify: () => void) => source.subscribe(notify), [source]);
  const get = useCallback(() => source.get(), [source]);
  return useSyncExternalStore(subscribe, get, get);
}

/** What `useConnection()` returns: the state, with `reason` and `error` when there are any. */
export function useConnection(): ConnectionState {
  return useQuery(useClient().connection);
}

/** The user's rooms, newest activity first, with decoded previews and unread counts. */
export function useInbox(opts: { archived?: boolean } = {}): InboxSnapshot {
  const client = useClient();
  const archived = opts.archived;
  return useQuery(useMemo(() => client.inbox(archived === undefined ? undefined : { archived }), [client, archived]));
}

export interface RoomHook {
  /** Undefined while the room has no stored row yet. */
  room: RoomView | undefined;
  members: Member[];
  /** The user's own membership. */
  me: Member | undefined;
  permissions: RoomPermissions | undefined;
  isLoading: boolean;
  markRead(key?: string): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  setArchived(archived: boolean): Promise<void>;
  hide(): Promise<void>;
}

const NO_MEMBERS: Member[] = [];

/** One room: its details, members, the user's membership and permissions. Mounts the room while the component is. */
export function useRoom(roomId: string): RoomHook {
  const client = useClient();
  useEffect(() => client.mountRoom(roomId), [client, roomId]);
  const snapshot = useQuery(useMemo(() => client.room(roomId), [client, roomId]));
  const actions = useMemo(
    () => ({
      markRead: (key?: string) => client.markRead(roomId, key),
      setMuted: (muted: boolean) => client.setMuted(roomId, muted),
      setArchived: (archived: boolean) => client.setArchived(roomId, archived),
      hide: () => client.hide(roomId),
    }),
    [client, roomId],
  );
  const { room, isLoading } = snapshot;
  return useMemo(
    () => ({ room, members: room?.members ?? NO_MEMBERS, me: room?.me, permissions: room?.permissions, isLoading, ...actions }),
    [room, isLoading, actions],
  );
}

export interface MessagesHook {
  messages: Message[];
  hasOlder: boolean;
  isLoadingOlder: boolean;
  /** True until the room has its first page. */
  isLoading: boolean;
  loadOlder(): Promise<void>;
}

/** The room's messages, oldest first, with pending sends in place. Mounts the room while the component is. */
export function useMessages(roomId: string): MessagesHook {
  const client = useClient();
  useEffect(() => client.mountRoom(roomId), [client, roomId]);
  const snapshot = useQuery(useMemo(() => client.messages(roomId), [client, roomId]));
  const loadOlder = useCallback(() => client.loadOlder(roomId), [client, roomId]);
  return useMemo(() => ({ ...snapshot, loadOlder }), [snapshot, loadOlder]);
}

export interface SendHook {
  send(text: string, opts?: Parameters<ReturnType<typeof useClient>["send"]>[2]): Promise<void>;
  edit(key: string, text: string): Promise<void>;
  remove(key: string): Promise<void>;
  react(key: string, emoji: string, on: boolean): Promise<void>;
  hideMessage(key: string): Promise<void>;
}

/** The actions on a room's messages. Each resolves once the write is stored, not once it is sent. */
export function useSend(roomId: string): SendHook {
  const client = useClient();
  return useMemo(
    () => ({
      send: (text, opts) => client.send(roomId, text, opts),
      edit: (key, text) => client.edit(roomId, key, text),
      remove: (key) => client.remove(roomId, key),
      react: (key, emoji, on) => client.react(roomId, key, emoji, on),
      hideMessage: (key) => client.hideMessage(roomId, key),
    }),
    [client, roomId],
  );
}

export interface TypingHook {
  typingUsers: Sender[];
  /** `true` goes out at most once per 3 s. Leaving the component, or changing room, sends `false`. */
  setTyping(isTyping: boolean): void;
}

export function useTyping(roomId: string): TypingHook {
  const client = useClient();
  const { typingUsers } = useQuery(useMemo(() => client.typing(roomId), [client, roomId]));
  const setTyping = useCallback((isTyping: boolean) => client.setTyping(roomId, isTyping), [client, roomId]);
  useEffect(() => () => client.setTyping(roomId, false), [client, roomId]);
  return useMemo(() => ({ typingUsers, setTyping }), [typingUsers, setTyping]);
}

export interface PresenceHook {
  /** One status per requested user; a user the server did not report is `offline`. */
  statuses: PresenceSnapshot["statuses"];
  /** The user's own chosen intent, once known. */
  intent: PresenceIntent | undefined;
  /** Rejects with `version_conflict` after taking the newer intent. */
  setIntent(intent: PresenceIntent): Promise<void>;
}

/** The statuses of `userIds`. The list can be a new array on every render: it counts by content. */
export function usePresence(userIds: readonly string[]): PresenceHook {
  const client = useClient();
  const key = JSON.stringify([...new Set(userIds)].sort());
  const ids = useMemo(() => JSON.parse(key) as string[], [key]);
  const { statuses, intent } = useQuery(useMemo(() => client.presence(ids), [client, ids]));
  const setIntent = useCallback((next: PresenceIntent) => client.setIntent(next), [client]);
  return useMemo(() => ({ statuses, intent, setIntent }), [statuses, intent, setIntent]);
}

/** One message, for a reply preview or the media viewer, without subscribing to the whole room. */
export function useMessage(roomId: string, key: string): Message | undefined {
  const client = useClient();
  return useQuery(useMemo(() => client.message(roomId, key), [client, roomId, key]));
}

/** The download URL of one attachment, kept fresh while the component is mounted. */
export function useAttachment(attachmentId: string): AttachmentSnapshot {
  const client = useClient();
  return useQuery(useMemo(() => client.attachment(attachmentId), [client, attachmentId]));
}
