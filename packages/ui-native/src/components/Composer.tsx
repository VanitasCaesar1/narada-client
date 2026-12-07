import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ComponentRef, ReactElement } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import type { PickedFile } from "@narada/core";
import { useMessage, useRoom, useSend, useTyping } from "@narada/react";
import { copy, replyText } from "@narada/ui-shared";
import { textStyle, useDrafts, useThemeContext } from "../theme/provider";
import { Button, LinkButton, TAP_TARGET } from "./parts";

export interface ComposerProps {
  roomId: string;
  /** The key of the message being answered. */
  replyTo?: string | null;
  onCancelReply?(): void;
  /** Resolves to the files the user chose. The kit picks none itself, so it adds no media dependency. */
  pickAttachments?(): Promise<PickedFile[]>;
}

/** The box grows with its text up to this many lines. */
const MAX_LINES = 6;

function ReplyPreview({ roomId, replyKey, onCancel }: { roomId: string; replyKey: string; onCancel?: () => void }): ReactElement {
  const { theme, colors } = useThemeContext();
  const target = useMessage(roomId, replyKey);
  const caption = textStyle(theme, "caption", colors.text);
  return (
    <View style={[styles.reply, { gap: theme.spacing.m, paddingStart: theme.spacing.s, borderStartColor: colors.accent }]}>
      <View style={styles.replyText}>
        <Text style={[caption, styles.name]}>{target?.sender.displayName ?? copy.composer.reply}</Text>
        <Text numberOfLines={1} style={caption}>
          {replyText(target)}
        </Text>
      </View>
      <LinkButton label={copy.composer.cancel} {...(onCancel === undefined ? {} : { onPress: onCancel })} />
    </View>
  );
}

/**
 * The box a message is written in. The return key starts a new line and the Send button sends. The
 * text is kept per room while the session lasts (in memory, not across a restart).
 */
export function Composer({ roomId, replyTo = null, onCancelReply, pickAttachments }: ComposerProps): ReactElement {
  const { theme, colors } = useThemeContext();
  const drafts = useDrafts();
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(roomId), () => "");
  const { room, permissions } = useRoom(roomId);
  const { send } = useSend(roomId);
  const { setTyping } = useTyping(roomId);
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [failed, setFailed] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const input = useRef<ComponentRef<typeof TextInput>>(null);

  // Choosing a message to answer puts the cursor in the box.
  useEffect(() => {
    if (replyTo !== null) input.current?.focus();
  }, [replyTo]);

  if (permissions?.send === false) {
    return (
      <View style={[styles.closed, { padding: theme.spacing.l, borderTopColor: colors.border }]}>
        <Text style={[textStyle(theme, "body", colors.textMuted), styles.closedText]}>{copy.composer.closed}</Text>
      </View>
    );
  }

  const empty = draft.trim() === "" && files.length === 0;
  const pad = theme.spacing.s;
  const line = theme.type.body.lineHeight;
  const height = Math.min(line * MAX_LINES + pad * 2, Math.max(contentHeight + pad * 2, line + pad * 2, TAP_TARGET));

  const submit = async (): Promise<void> => {
    const text = draft.trim();
    if (text === "" && files.length === 0) return;
    const attachments = files;
    drafts.clear(roomId);
    setFiles([]);
    setFailed(false);
    setTyping(false);
    setContentHeight(0);
    try {
      await send(text, { ...(attachments.length > 0 ? { attachments } : {}), ...(replyTo === null ? {} : { replyTo }) });
      if (replyTo !== null) onCancelReply?.();
    } catch {
      // The write was not stored: give the text and files back.
      if (drafts.get(roomId) === "") drafts.set(roomId, draft);
      setFiles(attachments);
      setFailed(true);
    }
  };

  const attach = async (): Promise<void> => {
    if (pickAttachments === undefined) return;
    try {
      const picked = await pickAttachments();
      if (picked.length > 0) setFiles((current) => [...current, ...picked]);
    } catch {
      // The picker was dismissed or failed: nothing was chosen.
    }
  };

  return (
    <View style={[styles.composer, { gap: theme.spacing.s, paddingHorizontal: theme.spacing.l, paddingTop: theme.spacing.s, paddingBottom: theme.spacing.m, borderTopColor: colors.border }]}>
      {replyTo !== null && <ReplyPreview roomId={roomId} replyKey={replyTo} {...(onCancelReply === undefined ? {} : { onCancel: onCancelReply })} />}
      {files.length > 0 && (
        <View accessibilityLabel={copy.composer.filesLabel} style={[styles.files, { gap: theme.spacing.s }]}>
          {files.map((file, i) => (
            <View key={`${file.name}:${i}`} style={[styles.chip, { gap: theme.spacing.s, paddingHorizontal: theme.spacing.s, paddingVertical: theme.spacing.xs, borderColor: colors.border, borderRadius: theme.radii.input }]}>
              <Text numberOfLines={1} style={[textStyle(theme, "caption", colors.text), styles.chipName]}>
                {file.name}
              </Text>
              <LinkButton label={copy.composer.remove} accessibilityLabel={copy.composer.removeFile(file.name)} onPress={() => setFiles((current) => current.filter((_, at) => at !== i))} />
            </View>
          ))}
        </View>
      )}
      {failed && (
        <Text accessibilityRole="alert" accessibilityLiveRegion="assertive" style={textStyle(theme, "caption", colors.danger)}>
          {copy.composer.failed}
        </Text>
      )}
      <View style={[styles.row, { gap: theme.spacing.s }]}>
        {pickAttachments !== undefined && room?.canUpload === true && <Button label={copy.composer.attach} onPress={() => void attach()} />}
        <TextInput
          ref={input}
          accessibilityLabel={copy.composer.message}
          multiline
          value={draft}
          onChangeText={(text) => {
            drafts.set(roomId, text);
            setTyping(text.trim() !== "");
          }}
          onContentSizeChange={(event) => setContentHeight(event.nativeEvent.contentSize.height)}
          placeholderTextColor={colors.textMuted}
          selectionColor={colors.accent}
          textAlignVertical="top"
          style={[
            textStyle(theme, "body", colors.text),
            styles.input,
            { height, paddingHorizontal: theme.spacing.m, paddingVertical: pad, borderColor: colors.border, borderRadius: theme.radii.input, backgroundColor: colors.surface },
          ]}
        />
        <Button label={copy.composer.send} primary disabled={empty} onPress={() => void submit()} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  composer: { borderTopWidth: StyleSheet.hairlineWidth },
  closed: { borderTopWidth: StyleSheet.hairlineWidth },
  closedText: { textAlign: "center" },
  row: { flexDirection: "row", alignItems: "flex-end" },
  input: { flex: 1, minWidth: 0, borderWidth: 1, borderCurve: "continuous" },
  reply: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderStartWidth: 2 },
  replyText: { flex: 1, minWidth: 0 },
  name: { fontWeight: "600" },
  files: { flexDirection: "row", flexWrap: "wrap" },
  chip: { flexDirection: "row", alignItems: "center", maxWidth: "100%", borderWidth: 1 },
  chipName: { flexShrink: 1 },
});
