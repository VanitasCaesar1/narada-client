import type { ReactElement } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { useInbox } from "@narada/react";
import type { InboxRoom } from "@narada/core";
import { copy } from "@narada/ui-shared";
import { useDelayedFlag } from "../hooks";
import { SlotsProvider, useSlot } from "../slots";
import type { NaradaComponents } from "../slots";
import { textStyle, useThemeContext } from "../theme/provider";
import { Skeleton } from "./parts";
import { ROW_HEIGHT, RoomRow } from "./RoomRow";

export interface InboxScreenProps {
  onOpenRoom(roomId: string): void;
  components?: Partial<NaradaComponents>;
}

function SkeletonRows(): ReactElement {
  const { theme } = useThemeContext();
  return (
    <View testID="inbox-skeleton" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
      {Array.from({ length: 8 }, (_, i) => (
        <View key={i} style={[styles.skeletonRow, { paddingHorizontal: theme.spacing.l, gap: theme.spacing.m }]}>
          <Skeleton width={44} height={44} radius={theme.radii.avatar} />
          <View style={[styles.skeletonLines, { gap: theme.spacing.s }]}>
            <Skeleton width={`${45 + ((i * 13) % 30)}%`} height={12} />
            <Skeleton width={`${60 + ((i * 7) % 30)}%`} height={12} />
          </View>
        </View>
      ))}
    </View>
  );
}

const keyOf = (room: InboxRoom): string => room.id;
const layoutOf = (_data: ArrayLike<InboxRoom> | null | undefined, index: number): { length: number; offset: number; index: number } => ({ length: ROW_HEIGHT, offset: ROW_HEIGHT * index, index });

function InboxBody({ onOpenRoom }: InboxScreenProps): ReactElement {
  const Row = useSlot("RoomRow", RoomRow);
  const { theme, colors } = useThemeContext();
  const { rooms, isLoading } = useInbox();
  const showSkeleton = useDelayedFlag(isLoading && rooms.length === 0, 200);
  return (
    <View style={styles.screen} accessibilityLabel={copy.inbox.title}>
      <View style={[styles.header, { paddingHorizontal: theme.spacing.l, paddingVertical: theme.spacing.m, borderBottomColor: colors.border }]}>
        <Text accessibilityRole="header" style={textStyle(theme, "title", colors.text)} lineBreakStrategyIOS="push-out" textBreakStrategy="balanced">
          {copy.inbox.title}
        </Text>
      </View>
      <FlatList
        testID="rooms"
        data={rooms}
        keyExtractor={keyOf}
        getItemLayout={layoutOf}
        renderItem={({ item }) => <Row room={item} onPress={() => onOpenRoom(item.id)} />}
        initialNumToRender={12}
        windowSize={7}
        accessibilityState={{ busy: isLoading }}
        ListHeaderComponent={showSkeleton ? <SkeletonRows /> : undefined}
        ListEmptyComponent={
          isLoading ? undefined : (
            <Text style={[textStyle(theme, "body", colors.textMuted), styles.empty, { padding: theme.spacing.xl }]} lineBreakStrategyIOS="push-out" textBreakStrategy="balanced">
              {copy.inbox.empty}
            </Text>
          )
        }
        style={styles.list}
      />
    </View>
  );
}

/** The user's rooms, newest activity first, in a list. */
export function InboxScreen(props: InboxScreenProps): ReactElement {
  return (
    <SlotsProvider components={props.components}>
      <InboxBody {...props} />
    </SlotsProvider>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { borderBottomWidth: StyleSheet.hairlineWidth },
  list: { flex: 1 },
  empty: { textAlign: "center" },
  skeletonRow: { height: ROW_HEIGHT, flexDirection: "row", alignItems: "center" },
  skeletonLines: { flex: 1 },
});
