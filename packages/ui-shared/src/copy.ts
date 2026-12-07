// The words the kits show, and the rules that choose them. Both kits import this file, so the web
// and the native screens say the same thing and a copy change is made once.

import type { ConnectionState, Message } from "@narada/core";
import { replySnippet } from "@narada/react";

export interface Copy {
  inbox: { title: string; empty: string };
  /** The accessible name of a room screen whose room has not loaded. */
  roomFallback: string;
  message: {
    earlier: string;
    deleted: string;
    attachment: string;
    uploading: string;
    actions: string;
    sending: string;
    notSent: string;
    retry: string;
    discard: string;
    edited: string;
  };
  composer: {
    closed: string;
    filesLabel: string;
    failed: string;
    attach: string;
    message: string;
    send: string;
    remove: string;
    removeFile(name: string): string;
    reply: string;
    cancel: string;
  };
  actions: { reply: string; react(emoji: string): string };
  attachment: { open(name: string): string };
  viewer: { cantLoad: string; tryAgain: string; close: string; previous: string; next: string; open(name: string): string; position(at: number, count: number): string };
  /** What a screen reader adds after an unread count. */
  unread(muted: boolean): string;
}

export const copy: Copy = {
  inbox: { title: "Chats", empty: "No conversations yet." },
  roomFallback: "Room",
  message: {
    earlier: "Earlier message",
    deleted: "Message deleted",
    attachment: "Attachment",
    uploading: "Uploading",
    actions: "Message actions",
    sending: "Sending…",
    notSent: "Not sent",
    retry: "Retry",
    discard: "Discard",
    edited: "Edited",
  },
  composer: {
    closed: "You can't send messages in this room.",
    filesLabel: "Files to send",
    failed: "Couldn't send. Try again.",
    attach: "Attach",
    message: "Message",
    send: "Send",
    remove: "Remove",
    removeFile: (name) => `Remove ${name}`,
    reply: "Reply",
    cancel: "Cancel",
  },
  actions: { reply: "Reply", react: (emoji) => `React with ${emoji}` },
  attachment: { open: (name) => `Open ${name}` },
  viewer: {
    cantLoad: "Can't load this file.",
    tryAgain: "Try again",
    close: "Close",
    previous: "Previous",
    next: "Next",
    open: (name) => `Open ${name}`,
    position: (at, count) => `${at} / ${count}`,
  },
  unread: (muted) => ` unread${muted ? ", muted" : ""}`,
};

/** The reactions a long press offers. */
export const QUICK_REACTIONS: readonly string[] = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

/** What a reply quote or reply preview says about the message it answers (`undefined`: not in the cache). */
export function replyText(target: Message | undefined): string {
  if (target === undefined) return copy.message.earlier;
  return replySnippet(target) ?? (target.deleted ? copy.message.deleted : copy.message.attachment);
}

export interface ConnectionNotice {
  text: string;
  tone: "info" | "alert";
}

const REASONS: Record<string, string> = {
  unauthorized: "You've been signed out.",
  device_revoked: "This device was signed out.",
  user_mismatch: "You've been signed out.",
  logged_out: "You've been signed out.",
  account_suspended: "This account is suspended.",
  server_too_old: "This server is too old for this app.",
  versionchange: "Reload this page to continue.",
};

/** What to tell the user about the connection, or null when it needs no comment. */
export function connectionNotice({ state, reason }: ConnectionState): ConnectionNotice | null {
  switch (state) {
    case "connecting":
      return { text: "Connecting…", tone: "info" };
    case "offline":
      return { text: "Offline. Messages send when you're back online.", tone: "info" };
    case "signed_out":
      return { text: (reason !== undefined && REASONS[reason]) || "You've been signed out.", tone: "alert" };
    case "blocked":
      return { text: (reason !== undefined && REASONS[reason]) || "This app can't open its local data.", tone: "alert" };
    case "reload":
      return { text: "Reload this page to continue.", tone: "alert" };
    default:
      return null;
  }
}
