import { createContext, useContext, useMemo } from "react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import type { AttachmentGridProps } from "./components/AttachmentGrid";
import type { ComposerProps } from "./components/Composer";
import type { ConnectionBannerProps } from "./components/ConnectionBanner";
import type { MediaViewerProps } from "./components/MediaViewer";
import type { MessageActionsProps } from "./components/MessageActions";
import type { MessageBubbleProps } from "./components/MessageBubble";
import type { MessageListProps } from "./components/MessageList";
import type { ReactionBarProps } from "./components/ReactionBar";
import type { RoomRowProps } from "./components/RoomRow";
import type { TypingIndicatorProps } from "./components/TypingIndicator";

/**
 * The parts an app can replace. A slot gets the same props as the built-in part (design, "UI
 * kits"). Every screen takes `components`; a part inside a screen finds its slots here.
 */
export interface NaradaComponents {
  RoomRow: ComponentType<RoomRowProps>;
  MessageList: ComponentType<MessageListProps>;
  MessageBubble: ComponentType<MessageBubbleProps>;
  Composer: ComponentType<ComposerProps>;
  TypingIndicator: ComponentType<TypingIndicatorProps>;
  ReactionBar: ComponentType<ReactionBarProps>;
  AttachmentGrid: ComponentType<AttachmentGridProps>;
  MediaViewer: ComponentType<MediaViewerProps>;
  ConnectionBanner: ComponentType<ConnectionBannerProps>;
  MessageActions: ComponentType<MessageActionsProps>;
}

const SlotsContext = createContext<Partial<NaradaComponents>>({});
SlotsContext.displayName = "NaradaSlots";

export function SlotsProvider(props: { components: Partial<NaradaComponents> | undefined; children: ReactNode }): ReactElement {
  const parent = useContext(SlotsContext);
  const { components, children } = props;
  const merged = useMemo(() => (components === undefined ? parent : { ...parent, ...components }), [parent, components]);
  return <SlotsContext.Provider value={merged}>{children}</SlotsContext.Provider>;
}

/** The app's replacement for a part, or the built-in one. */
export function useSlot<K extends keyof NaradaComponents>(name: K, builtIn: NaradaComponents[K]): NaradaComponents[K] {
  return useContext(SlotsContext)[name] ?? builtIn;
}

/**
 * Lets a bubble open the media viewer at the list's level: a viewer drawn by the bubble would go
 * away with it when the list scrolls its row out of the window (a new message arriving, say).
 */
export interface ViewerControl {
  open(attachmentIds: string[], index: number): void;
}

export const ViewerContext = createContext<ViewerControl | undefined>(undefined);
ViewerContext.displayName = "NaradaViewer";
