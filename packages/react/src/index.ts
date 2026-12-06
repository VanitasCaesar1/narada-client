// The public API of @narada/react: the provider, the hooks over the client's live queries, and the
// thread helpers the UI kits share.

export { NaradaProvider } from "./provider";
export type { NaradaProviderProps } from "./provider";
export {
  useAttachment,
  useClient,
  useConnection,
  useInbox,
  useMessage,
  useMessages,
  usePresence,
  useRoom,
  useSend,
  useTyping,
} from "./hooks";
export type { MessagesHook, PresenceHook, RoomHook, SendHook, TypingHook } from "./hooks";
export { dayKey, sameDay, startsDay } from "./thread/days";
export { GROUP_GAP_MS, bubbleCorners, groupPositions, groupsWith, threadItems } from "./thread/group";
export type { BubbleCorners, CornerStyle, GroupPosition, ThreadDay, ThreadItem, ThreadMessage, ThreadOptions } from "./thread/group";
export { SNIPPET_MAX_CODE_POINTS, replySnippet } from "./thread/reply";
export { createDraftStore } from "./thread/drafts";
export type { DraftStore } from "./thread/drafts";
