# Think Ahead · 先想一步

<img src="assets/icon-180.png" width="72" align="right" alt="Think Ahead icon">

<p><a href="README.md">简体中文</a> · <strong>English</strong></p>

> [!IMPORTANT]
> **Uses extra tokens.** After every completed assistant reply, Think Ahead makes an additional model request to generate a suggested next message. That call appears in Harness usage and billing. Filling with `Tab` does not call the model, but every double-tap `Tab` replacement does (and the new candidate is then filled automatically). Check your model pricing and usage budget before enabling it.

Think Ahead is a DeepSeek Harness composer plugin. After each assistant reply, it predicts one message you are likely to send next and shows it inline in the composer's existing placeholder — no separate suggestion panel.

## How it works

- **Appears automatically.** Once an assistant reply finishes, the placeholder becomes a suggested message with a `Tab 填入 · 双击 Tab 换一句` hint.
- **`Tab` fills.** With focus in the chat composer, press `Tab` once to write the suggestion into the composer for editing. It is **not sent**. Modified `Tab` shortcuts and normal `Tab` navigation elsewhere are untouched.
- **Double-tap `Tab` replaces.** Two presses within 500 ms clear the current suggestion, show `正在生成下一句…` (with a spinner), and auto-fill the new candidate when ready — without sending it. If the composer already holds a plugin-filled suggestion, the first `Tab` still follows normal focus navigation and the second `Tab` still triggers replacement instead of getting stuck switching controls.
- **While generating.** The placeholder shows `正在生成下一句…`. `Tab` does nothing during this state.
- **Your draft wins.** Once the composer contains any text (whitespace included), or you have edited a plugin-filled suggestion by hand, Think Ahead never overwrites, deletes, or regenerates over it. Double-tap `Tab` never clears manual drafts.
- **Graceful fallback.** On failure, cancellation, or an unavailable model, the original composer placeholder returns and normal chat is unaffected.
- **Fresh wording.** Replacements ask for a different angle or phrasing and locally avoid immediately repeating the previous suggestion.

## Important: token usage and model choice

This is the most important thing to know about the plugin:

| When | Extra model call |
| --- | --- |
| Each time an assistant reply completes and a new suggestion is requested | 1 |
| Double-tap `Tab` replacement | 1 (then auto-fills on success) |
| Refreshing or reopening a conversation with history and regenerating a candidate | 1 |
| Starting to type before or during generation | In-flight request is cancelled; draft is untouched |
| Disabling or uninstalling the plugin | No further calls |

- Suggestions use **the model of the session's latest assistant reply**. If that information is unavailable, the plugin falls back to the host's current default model.
- Requests go through Harness's model service, so they count toward Harness usage and may add cost.
- Each request carries at most 12 recent conversation excerpts (client cap about 10,000 characters; host re-validates 20 messages / 16,000 characters). Unsent composer drafts are never included.
- The plugin never sends messages or performs actions on your behalf.
- To stop extra token usage, disable or uninstall Think Ahead in plugin management.

## Compatibility

- Verified on **DeepSeek Harness 0.4.1-alpha.2 on Windows (web GUI)**: inline placeholder candidate, single-`Tab` fill, double-`Tab` replacement, auto-fill, and draft protection. The plugin adapts to the new immutable-order, keyed-node conversation snapshot while retaining compatibility with the legacy `ChatView.legacy.nodes` shape from `0.3.x`.
- `package.json` declares `engines.dsh >=0.3.0-rc.4`. It relies on the `conversation.input.placeholder` and `conversation.composer.dock` slots and `ctx.llm.stream()`; future DSH releases may require updates if those interfaces change.
- Pure Host same-origin route + client slots. No native binaries, external services, or telemetry.

## Install

1. Download `dsh-think-ahead-1.0.1.tgz` from [Releases](https://github.com/KaFuuChino2006/dsh-think-ahead/releases) and install it as a local bundle into your DSH Desktop profile. Once listed, you can also install it by searching **Think Ahead / 先想一步** in the DSH plugin market (dsh-market).
2. If the Harness window is already open, **refresh it** (`Ctrl+R`) so the new client plugin loads.
3. Wait for an assistant reply to finish; the suggestion appears in the composer placeholder.

## Privacy and permissions

- Only recent conversation text from the current session is read to generate suggestions. Other sessions and local files are not read.
- No email, account, device identifier, or telemetry is collected. Model calls reuse Harness's own authentication and provider configuration.
- Closing the page, refreshing, switching sessions, or starting to type cancels any in-flight suggestion request.

## Development

```bash
npm test
```

The zero-dependency suite covers host route validation, model selection, and stream parsing; the client placeholder state machine, `Tab` fill, double-`Tab` replacement within 500 ms, auto-fill, cancellation, and draft protection; and compatibility with both new and legacy conversation snapshots (25 tests).

Layout:

- `index.js`: host same-origin route `/think-ahead/api/suggest`, request validation, and `ctx.llm.stream()`.
- `client.js`: `conversation.input.placeholder` component plus the persistent `conversation.composer.dock` keyboard controller.
- `cordis.patch.yml`, `package.json`: DSH bundle manifest.
- `locale/`, `docs/`, `icon.svg`: metadata, detail pages, and icon.

## License

[MIT](LICENSE) © 2026 KaFuuChino2006
