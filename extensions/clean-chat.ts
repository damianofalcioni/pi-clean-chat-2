/**
 * Clean chat view: toggle hiding every transcript item that is not a user,
 * skill invocation, assistant message, or /session info (tool calls/results, bash executions, custom messages,
 * compaction/branch summaries, notices, errors, startup banners, ...),
 * assistant thinking blocks, and intermediate assistant replies (tool-calling
 * replies that are not the last visible reply of their user turn).
 *
 * Shortcut: alt+h   Command: /clean-chat  (both toggle)
 *
 * Clean chat is only changed manually. The setting is saved per session as a
 * custom session entry and restored when the session is started/resumed.
 *
 * Pi has no public API for filtering the transcript, so this wraps the
 * render() of the interactive chat container. The mode flag lives on the
 * container itself so the wrapper survives /reload without double patching.
 */
import {
	AssistantMessageComponent,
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
/** Per assistant component: whether it currently renders thinking blocks. */
const FULL = Symbol.for("pi.clean-chat.full");
/** Also hide intermediate (non-terminal) assistant replies of each user turn. */
const TERMINAL_ONLY = true;
/** Custom session entry type that stores the per-session setting. */
const ENTRY_TYPE = "clean-chat";
const KEEP = new Set(["UserMessageComponent", "AssistantMessageComponent", "SkillInvocationMessageComponent"]);
/** Components that start a new user turn. */
const TURN_START = new Set(["UserMessageComponent", "SkillInvocationMessageComponent"]);
/** Per component: cached result of isSessionInfo(). */
const SESSION_INFO = Symbol.for("pi.clean-chat.session-info");
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * Output of the /session command: a ThemedText whose build() starts with
 * "Session Info". Detected by content since ThemedText is not exported.
 */
function isSessionInfo(c: Comp): boolean {
	if (typeof c[SESSION_INFO] === "boolean") return c[SESSION_INFO] as boolean;
	let result = false;
	const build = (c as { build?: unknown }).build;
	if (typeof build === "function") {
		try {
			const text = build.call(c);
			result = typeof text === "string" && text.replace(ANSI, "").trimStart().startsWith("Session Info");
		} catch {
			result = false;
		}
	}
	c[SESSION_INFO] = result;
	return result;
}

/** Components shown in clean chat mode. */
const kept = (c: Comp) => KEEP.has(kind(c)) || isSessionInfo(c);

type Comp = { render(width: number): string[]; children?: Comp[]; [k: symbol]: unknown; mouseLayout?: unknown };

/**
 * Canonical component kind. Identity checks first (robust to minified/renamed
 * classes), then the constructor name as a fallback.
 */
const CLASSES: [abstract new (...args: never[]) => unknown, string][] = [
	[UserMessageComponent, "UserMessageComponent"],
	[AssistantMessageComponent, "AssistantMessageComponent"],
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

const hasToolCalls = (c: Comp) =>
	(c as AssistantComp).lastMessage?.content?.some((b) => b.type === "toolCall") ?? false;

function patch(chat: Comp) {
	if (chat[PATCHED]) return;
	chat[PATCHED] = true;
	const original = chat.render.bind(chat);
	chat.render = (width: number) => {
		const kids = chat.children ?? [];
		const on = !!chat[STATE];
		syncThinking(kids, () => !on);
		if (!on) return original(width);

		// Pass 1: render kept messages.
		const outputs = new Map<Comp, string[]>();
		for (const child of kids) if (kept(child)) outputs.set(child, child.render(width));
		// Hide intermediate assistant replies: those with tool calls that are not
		// the last visible reply of their user turn. Replies without tool calls
		// are terminal (final answer, error, abort) and always stay, so missing
		// turn boundaries (image-only prompts, extension triggered turns) can only
		// under-hide, never hide a final answer. Keeping the last visible reply
		// covers thinking-only final replies.
		const hidden = new Set<Comp>();
		if (TERMINAL_ONLY) {
			let segment: Comp[] = [];
			const flush = () => {
				for (const c of segment.slice(0, -1)) if (hasToolCalls(c)) hidden.add(c);
				segment = [];
			};
			for (const child of kids) {
				const name = kind(child);
				if (TURN_START.has(name)) flush();
				else if (name === "AssistantMessageComponent" && outputs.get(child)!.length > 0) segment.push(child);
			}
			flush();
		}
		// Pass 2: assemble.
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
			} else if (outputs.has(child)) {
				out = hidden.has(child) ? [] : outputs.get(child)!;
				if (out.length === 0) return; // hidden or thinking-only reply
				emitPendingSpacer();
			}
			mouseChildren.push({ component: child, height: out.length });
			lines.push(...out);
		});
		chat.mouseLayout = { width, children: mouseChildren };
		return lines;
	};
}

/** Latest saved clean chat setting of the current session (default off). */
function savedState(ctx: ExtensionContext): boolean {
	const entries = ctx.sessionManager.getEntries() as { type: string; customType?: string; data?: unknown }[];
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "custom" && e.customType === ENTRY_TYPE) return !!(e.data as { enabled?: boolean } | undefined)?.enabled;
	}
	return false;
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

	pi.registerShortcut(SHORTCUT, {
		description: "Toggle clean chat mode (hide thinking and non user/assistant messages)",
		handler: (ctx) => toggle(ctx),
	});

	pi.registerCommand("clean-chat", {
		description: "Toggle clean chat mode (hide thinking and non user/assistant messages)",
		handler: async (_args, ctx) => toggle(ctx),
	});

	// Restore the saved per-session setting on startup, resume, new, fork and /reload.
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		apply(ctx, savedState(ctx));
	});
}
