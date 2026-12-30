# pi-clean-chat-2

A fork of [Tianren Dong's pi-clean-chat](https://github.com/tianrendong/pi-clean-chat) for the [Pi](https://github.com/earendil-works/pi) terminal UI.

## What’s improved over the original

- **Clean chat starts on.** Fresh sessions use the clean view automatically. Manual changes are saved in the current session and restored on resume or reload.
- **Assistant progress stays visible.** Text sent alongside tool calls remains in the transcript, along with user messages, final replies, skill invocations, and `/session` information. The clean view hides thinking and tool calls/results without deleting them from the session.
- **Extension output stays visible.** Informational notices, warnings, errors, and visible custom messages and entries remain in the transcript.

Press **Alt+H** or run `/clean-chat` to switch between the clean view and Pi's normal transcript.

## Install from a checkout

Requires Node.js 22.19 or later and Pi 1.12. Remove or disable upstream `pi-clean-chat` first; both versions register the same shortcut and command.

```sh
pi install .
```

To try it for one run from this directory:

```sh
pi -e ./extensions/clean-chat.ts
```

The extension wraps Pi's interactive transcript renderer. Check compatibility when upgrading Pi's TUI.

## Develop or package

```sh
npm ci
npm run typecheck
npm test
npm pack --dry-run
```

Pi loads the TypeScript entry point directly; no build step is needed.

## License

[MIT](LICENSE).
