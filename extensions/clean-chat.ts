/**
 * Clean chat view: keep all user messages, assistant replies (including text
 * sent alongside tool calls), skill invocations, notices, and visible
 * extension messages. Hide thinking blocks, tool calls/results, and other
 * transcript items. Adapted from pi-clean-chat by Tianren Dong.
 *
 * Shortcut: alt+h   Command: /clean-chat  (both toggle)
 *
 * Clean chat is enabled by default. Manual changes are saved per session as
 * custom session entries and restored when the session is resumed or reloaded.
 *
 * Pi has no public API for filtering the transcript, so this wraps the
 * render() of the interactive chat container. The mode flag lives on the
 * container itself so the wrapper survives /reload without double patching.
 */
import {
	AssistantMessageComponent,
	CustomMessageComponent,
	type ExtensionAPI,
	type ExtensionContext,
	SkillInvocationMessageComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Spacer } from "@earendil-works/pi-tui";

const SHORTCUT = "alt+h";
/** Clean chat filtering enabled. */
const STATE = Symbol.for("pi.clean-chat.hidden");
const PATCHED = Symbol.for("pi.clean-chat.patched");
const CHAT_PATCHED = Symbol.for("pi.clean-chat.render-with-extension-output");
/** Per assistant component: whether it currently renders thinking blocks. */
const FULL = Symbol.for("pi.clean-chat.full");
/** Custom session entry type that stores the per-session setting. */
const ENTRY_TYPE = "clean-chat";
const KEEP = new Set(["UserMessageComponent", "AssistantMessageComponent", "SkillInvocationMessageComponent"]);
// Pi uses ThemedText for both extension notifications and its own notices.
// Keep those, plus visible custom messages and rendered custom entries. This
// set is separate from KEEP so notices don't make us mistake the header for chat.
const OUTPUT = new Set(["ThemedText", "CustomMessageComponent", "CustomEntryComponent"]);

type Comp = { render(width: number): string[]; children?: Comp[]; [k: symbol]: unknown; mouseLayout?: unknown };

/**
 * Canonical component kind. Identity checks first (robust to minified/renamed
 * classes), then the constructor name as a fallback.
 */
const CLASSES: [abstract new (...args: never[]) => unknown, string][] = [
	[UserMessageComponent, "UserMessageComponent"],
	[AssistantMessageComponent, "AssistantMessageComponent"],
	[CustomMessageComponent, "CustomMessageComponent"],
	[SkillInvocationMessageComponent, "SkillInvocationMessageComponent"],
	[Spacer, "Spacer"],
];
const kind = (c: Comp): string => {
	for (const [cls, name] of CLASSES) if (typeof cls === "function" && c instanceof cls) return name;
	return (c?.constructor as { name?: string } | undefined)?.name ?? "";
};

function findChatContainer(tui: Comp): Comp | undefined {
	// Prefer the container that directly holds user/assistant components.
	const seen = new Set<Comp>();
	const stack: Comp[] = [...(tui.children ?? [])];
	while (stack.length) {
		const c = stack.pop()!;
		if (!c || seen.has(c)) continue;
		seen.add(c);
		const kids = Array.isArray(c.children) ? c.children : [];
		if (kids.some((k) => KEEP.has(kind(k)))) return c;
		for (const k of kids) if (!KEEP.has(kind(k))) stack.push(k);
	}
	// Fallback to the known layout: tui → documentContainer → [header, resources, chat].
	const chat = tui.children?.[0]?.children?.[2];
	return chat && Array.isArray(chat.children) ? chat : undefined;
}

type AssistantComp = Comp & {
	lastMessage?: { content: { type: string }[] };
	updateContent(message: unknown, isStreaming?: boolean): void;
};

/** Make an assistant component drop thinking blocks when its FULL flag is false. */
function patchAssistant(comp: AssistantComp): boolean {
	if (comp[PATCHED] || typeof comp.updateContent !== "function") return false;
	comp[PATCHED] = true;
	const original = comp.updateContent.bind(comp);
	comp.updateContent = (message, isStreaming) => {
		const msg = message as AssistantComp["lastMessage"];
		const shown =
			comp[FULL] === false && msg && Array.isArray(msg.content)
				? { ...msg, content: msg.content.filter((c) => c.type !== "thinking") }
				: message;
		original(shown, isStreaming);
		comp.lastMessage = msg; // keep the full message so toggling back restores thinking
	};
	return true;
}

/** Ensure each assistant component shows/hides thinking as wanted. */
function syncThinking(kids: Comp[], full: (index: number) => boolean) {
	kids.forEach((child, i) => {
		if (kind(child) !== "AssistantMessageComponent") return;
		const comp = child as AssistantComp;
		const fresh = patchAssistant(comp);
		const want = full(i);
		if (!fresh && comp[FULL] === want) return;
		comp[FULL] = want;
		if (comp.lastMessage) comp.updateContent(comp.lastMessage);
	});
}

function patch(chat: Comp) {
	if (chat[CHAT_PATCHED]) return;
	// Use a separate marker so /reload can replace the npm version's filter.
	chat[CHAT_PATCHED] = true;
	const original = chat.render.bind(chat);
	chat.render = (width: number) => {
		const kids = chat.children ?? [];
		const on = !!chat[STATE];
		syncThinking(kids, () => !on);
		if (!on) return original(width);

		const lines: string[] = [];
		const mouseChildren: { component: Comp; height: number }[] = [];
		let pendingSpacer: Comp | undefined;
		const emitPendingSpacer = () => {
			if (pendingSpacer && lines.length > 0) {
				const s = pendingSpacer.render(width);
				mouseChildren.push({ component: pendingSpacer, height: s.length });
				lines.push(...s);
			}
			pendingSpacer = undefined;
		};
		kids.forEach((child) => {
			const name = kind(child);
			let out: string[] = [];
			if (name === "Spacer") {
				// Keep at most one spacer, and only right before a kept message.
				pendingSpacer ??= child;
				return;
			} else if (KEEP.has(name) || OUTPUT.has(name)) {
				out = child.render(width);
				if (out.length === 0) return;
				emitPendingSpacer();
			}
			mouseChildren.push({ component: child, height: out.length });
			lines.push(...out);
		});
		chat.mouseLayout = { width, children: mouseChildren };
		return lines;
	};
}

/** Latest saved clean chat setting of the current session (default on). */
function savedState(ctx: ExtensionContext): boolean {
	const entries = ctx.sessionManager.getEntries() as { type: string; customType?: string; data?: unknown }[];
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "custom" && e.customType === ENTRY_TYPE) return !!(e.data as { enabled?: boolean } | undefined)?.enabled;
	}
	return true;
}

export default function (pi: ExtensionAPI) {
	let chat: Comp | undefined;

	const locate = (ctx: ExtensionContext): { tui?: Comp; chat?: Comp } => {
		let tui: Comp | undefined;
		ctx.ui.setWidget("clean-chat-probe", (t) => {
			tui = t as unknown as Comp;
			return { render: () => [], invalidate() {} };
		});
		ctx.ui.setWidget("clean-chat-probe", undefined);
		return { tui, chat: tui ? findChatContainer(tui) : undefined };
	};

	/** Apply the view state; returns false if the transcript could not be found. */
	const apply = (ctx: ExtensionContext, enabled: boolean): boolean => {
		const { tui, chat: found } = locate(ctx);
		chat = found ?? chat;
		if (!tui || !chat) return false;
		patch(chat);
		ctx.ui.setStatus("clean-chat", enabled ? ctx.ui.theme.fg("warning", "clean-chat") : undefined);
		if (!!chat[STATE] === enabled) return true;
		chat[STATE] = enabled;
		(tui as unknown as { requestRender(force?: boolean): void }).requestRender(true);
		return true;
	};

	const toggle = (ctx: ExtensionContext) => {
		const current = savedState(ctx);
		const next = !current;
		if (ctx.mode === "tui" && !apply(ctx, next)) {
			ctx.ui.notify("clean-chat: could not find the transcript container", "error");
			return;
		}
		if (next !== current) pi.appendEntry(ENTRY_TYPE, { enabled: next });
		ctx.ui.notify(`clean-chat ${next ? "enabled" : "disabled"}`, "info");
	};

	const description = "Toggle clean chat mode (keep messages and notices; hide thinking and tools)";
	pi.registerShortcut(SHORTCUT, {
		description,
		handler: (ctx) => toggle(ctx),
	});

	pi.registerCommand("clean-chat", {
		description,
		handler: async (_args, ctx) => toggle(ctx),
	});

	// Apply the saved per-session setting, or default to enabled if none was saved.
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		apply(ctx, savedState(ctx));
	});
}
