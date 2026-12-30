import assert from "node:assert/strict";
import { test } from "node:test";
import { Spacer } from "@earendil-works/pi-tui";
import cleanChat from "../extensions/clean-chat.ts";

class Text {
  constructor(text) { this.text = text; }
  render() { return [this.text]; }
}
class UserMessageComponent extends Text {}
class SkillInvocationMessageComponent extends Text {}
class ThemedText extends Text {}
class CustomMessageComponent extends Text {}
class CustomEntryComponent extends Text {}
class AssistantMessageComponent {
  constructor(message) { this.updateContent(message); }
  updateContent(message) {
    this.lastMessage = message;
    this.lines = message.content.filter((block) => block.type !== "toolCall").map((block) => block.text);
  }
  render() { return this.lines; }
}

const progressMessage = {
  content: [
    { type: "thinking", text: "Progress thinking" },
    { type: "text", text: "Assistant progress" },
    { type: "toolCall", name: "example" },
  ],
};

function transcript() {
  const progress = new AssistantMessageComponent(progressMessage);
  const chat = {
    children: [
      new Spacer(1),
      new UserMessageComponent("Question"),
      new Spacer(1),
      progress,
      new Text("Tool result"),
      new Spacer(1),
      new Spacer(1),
      new AssistantMessageComponent({ content: [{ type: "text", text: "Final reply" }] }),
      new SkillInvocationMessageComponent("Skill invocation"),
      new ThemedText("Session Info"),
      new ThemedText("Telegram polling stopped"),
      new ThemedText("Warning: Bot in use by another session"),
      new ThemedText("Error: Connection failed"),
      new CustomMessageComponent("Custom extension message"),
      new CustomEntryComponent("Rendered custom entry"),
    ],
    render(width) { return this.children.flatMap((child) => child.render(width)); },
  };
  return { chat, progress };
}

function load(chat, { entries = [], mode = "tui" } = {}) {
  const commands = new Map();
  const shortcuts = new Map();
  const events = new Map();
  const status = new Map();
  const notices = [];
  const tui = { children: [chat], requestRender() {} };
  const ctx = {
    mode,
    ui: {
      setWidget(_name, factory) { if (factory) factory(tui); },
      theme: { fg: (_color, text) => text },
      setStatus(name, text) { status.set(name, text); },
      notify(...args) { notices.push(args); },
    },
    sessionManager: { getEntries: () => entries },
  };
  cleanChat({
    registerCommand: (name, spec) => commands.set(name, spec.handler),
    registerShortcut: (key, spec) => shortcuts.set(key, spec.handler),
    on: (name, handler) => events.set(name, handler),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
  });
  return {
    entries, status, notices,
    start: () => events.get("session_start")({}, ctx),
    toggle: () => commands.get("clean-chat")("", ctx),
    shortcut: () => shortcuts.get("alt+h")(ctx),
  };
}

test("defaults to clean view and retains progress, replies, skills, and extension output", async () => {
  const { chat, progress } = transcript();
  const extension = load(chat);
  await extension.start();
  assert.equal(extension.status.get("clean-chat"), "clean-chat");
  assert.deepEqual(extension.entries, []);
  assert.deepEqual(chat.render(80).map((line) => line.trim()), [
    "Question", "", "Assistant progress", "", "Final reply", "Skill invocation", "Session Info",
    "Telegram polling stopped", "Warning: Bot in use by another session", "Error: Connection failed",
    "Custom extension message", "Rendered custom entry",
  ]);
  assert.equal(chat.mouseLayout.children.reduce((sum, item) => sum + item.height, 0), 12);
  assert.equal(progress.lastMessage, progressMessage);

  const streamed = { content: [{ type: "thinking", text: "More thinking" }, { type: "text", text: "More progress" }] };
  progress.updateContent(streamed, true);
  assert.ok(chat.render(80).includes("More progress"));
  assert.ok(!chat.render(80).includes("More thinking"));
  await extension.toggle();
  assert.ok(chat.render(80).includes("More thinking"));
  assert.ok(chat.render(80).includes("Tool result"));
  assert.equal(progress.lastMessage, streamed);
});

test("restores the latest saved toggle on reload and resume without patching twice", async () => {
  const { chat } = transcript();
  const first = load(chat);
  await first.start();
  const wrappedRender = chat.render;
  first.shortcut();
  assert.deepEqual(first.entries.at(-1), { type: "custom", customType: "clean-chat", data: { enabled: false } });

  const reloaded = load(chat, { entries: first.entries });
  await reloaded.start();
  assert.equal(chat.render, wrappedRender);
  assert.ok(chat.render(80).includes("Tool result"));
  await reloaded.toggle();
  assert.equal(reloaded.entries.at(-1).data.enabled, true);

  const resumedChat = transcript().chat;
  await load(resumedChat, { entries: reloaded.entries }).start();
  assert.ok(!resumedChat.render(80).includes("Tool result"));
  assert.ok(resumedChat.render(80).includes("Assistant progress"));

  const savedOffChat = transcript().chat;
  await load(savedOffChat, { entries: reloaded.entries.slice(0, -1) }).start();
  assert.ok(savedOffChat.render(80).includes("Tool result"));
});

test("replaces a legacy clean filter on reload without losing the full transcript", async () => {
  const { chat } = transcript();
  const full = chat.render.bind(chat);
  const clean = Symbol.for("pi.clean-chat.hidden");
  chat[clean] = true;
  chat[Symbol.for("pi.clean-chat.patched")] = true;
  const legacyRender = chat.render = (width) => chat[clean] ? ["Legacy clean output"] : full(width);

  const extension = load(chat);
  await extension.start();
  assert.notEqual(chat.render, legacyRender);
  assert.ok(chat.render(80).includes("Telegram polling stopped"));
  assert.ok(!chat.render(80).includes("Tool result"));
  await extension.toggle();
  assert.ok(chat.render(80).includes("Tool result"));
});

test("leaves non-interactive transcript rendering alone", async () => {
  const { chat } = transcript();
  const original = chat.render;
  const extension = load(chat, { mode: "rpc" });
  await extension.start();
  assert.equal(chat.render, original);
  assert.ok(!extension.status.has("clean-chat"));
});
