# Think Ahead · 先想一步

> **Important: uses extra tokens.** A suggestion makes one additional model request after each completed assistant reply, and every double-tap `Tab` replacement makes another request. Requests use the model from the session's latest reply (falling back to the host default) and count toward Harness usage and billing. Filling an existing suggestion with a single `Tab` makes no additional request. Disable or uninstall the plugin to stop extra calls.

![Think Ahead interaction flow](preview.svg)

## Features

- Shows the next-message suggestion inline in the composer's existing placeholder, without opening another panel.
- Press `Tab` once to fill the suggestion into the composer as a draft; it is not sent.
- Double-tap `Tab` within 500 ms to clear the current suggestion, show `正在生成下一句…` with a spinner, and auto-fill the fresh suggestion while keeping focus.
- Once the composer contains text (including whitespace) or the user edits a filled suggestion, drafts are never overwritten; typing during generation cancels auto-fill.
- On failure, cancellation, or an unavailable model, the original placeholder returns.

## Compatibility and implementation

- Verified on DeepSeek Harness Desktop 0.3.0-rc.4 on Windows: inline placeholder candidate, `Tab` fill, double-`Tab` replacement, auto-fill, and draft protection.
- Relies on the `conversation.input.placeholder` and `conversation.composer.dock` slots plus `ctx.llm.stream()`.
- The host registers only the same-origin route `/think-ahead/api/suggest`; no native binaries, external services, or telemetry.
- Only recent conversation excerpts from the current session are read for suggestions; other sessions and local files are not read. Closing, refreshing, switching sessions, or typing cancels an in-flight request.
