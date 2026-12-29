# whatsvelte-rust

A lightweight, low-RAM alternative to WhatsApp Desktop. Built with a Svelte frontend and a Rust backend, packaged together as a native desktop app using Tauri.

## Features

- **Rich Messaging**: Send and receive text, emojis, GIFs, voice messages, and media.
- **Cross-Platform**: Available for Windows, macOS, and Linux.
- **Simple Pairing**: Link your device by scanning a QR code, just like WhatsApp Web.
- **Optimized UI**: Responsive two-pane chat interface with built-in zoom, light/dark themes, and custom wallpapers.
- **Local History**: Chat history is stored on your device via IndexedDB, and loaded as you scroll to keep memory usage low.
- **Comprehensive Interactions**: Supports replies, reactions, edits, drafts, read receipts, and deleting messages for yourself or for everyone.
- **Media Support**: Images and stickers load automatically, while videos, audios, and documents load on click.
- **Albums & Lightbox**: Photos and videos sent together are grouped into an album grid, with a full-screen viewer to zoom, pan, and step through them.
- **Channels, Status & Archive**: Followed channels, status updates, and archived chats each get their own section in the chat list.
- **Native OS Integration**: Received documents open directly in your OS's default applications.
- **Privacy Controls**: Turn read receipts off entirely, and mute, pin, or archive chats.

## Development Phases

### Phase 1: Backend Integration & IPC ✅ (Completed)
- Integrated the [`whatsapp-rust`](https://github.com/oxidezap/whatsapp-rust) library.
- Built a robust event-driven bridge (Tauri IPC) to pass messages between Rust and Svelte.
- Implemented the core session manager and authentication commands.
- *See [`docs/phase-1-api-surface.md`](docs/phase-1-api-surface.md) for detailed IPC API mapping.*

### Phase 2: Svelte Frontend ✅ (Completed)
- Developed a reactive SPA using Svelte 5, Vite, and TypeScript.
- Implemented the primary UI: QR pairing screen, chat list, and conversation view.
- Added comprehensive message lifecycle support (replies, reactions, read receipts, edits, deletes).
- Implemented media downloading and local rendering via Tauri's asset protocol.
- Added local chat persistence, settings, themes, and the full-screen media viewer.
- Handled LID ↔ Phone Number identity unification (see [Known Issues](#known-issues)).
- *See [`docs/phase-2-frontend.md`](docs/phase-2-frontend.md) for architectural data flow.*

### Phase 3: Media Sending ✅ (Completed)
- Implemented frontend file selection, image compression, and thumbnail generation.
- Added voice, video, and camera capture via `MediaRecorder` and the webview's camera access.
- Enabled document, video, and audio sending via the backend.

### Phase 4: Packaging & CI/CD ✅ (Completed, first tagged as v0.2.2)
- Configured automated cross-platform builds via GitHub Actions.
- Pushing a version tag (e.g., `v1.0.0`) automatically generates and publishes release binaries for Windows (`.msi`/`.exe`, with `.exe` installers for ARM64 and 32-bit), macOS (`.dmg`/`.app`), and Linux (`.deb`/`.AppImage`).
- Added release scripts: `make release-<major|minor|patch>` bumps the version, then commits, tags, and pushes it (needs `jq`; use `release.bat` on Windows).

### Phase 5: Messaging & UX Polish ✅ (Completed, v1.0.0 – v1.2.1)
- Added a right-click menu to reply, edit, and delete, with delete for me / for everyone synced across devices.
- Added message drafts, clickable links, and media previews in quoted replies.
- Added a GIF picker, powered by KLIPY.
- Added ARM64 Windows builds.

### Phase 6: Memory, Security & Reliability ✅ (Completed, v1.3.0 – v1.4.0)
- Moved to per-message storage, so only recent messages stay in memory and older ones load from IndexedDB on demand.
- Streamed history sync and media downloads instead of loading them whole into memory.
- Added a content security policy, and limited the app's file access.
- Added photo/video albums, and sent GIFs as looping MP4s so they play on every client.
- Added frontend unit tests and 32-bit Windows builds.

### Phase 7: Smoother Chats & Accurate Read State ✅ (Completed, v1.5.0 – v2.0.0)
- Added smooth mouse-wheel scrolling, and zoom towards the cursor in the media viewer.
- Added mock modes, to work on the app without a WhatsApp connection.
- Reworked unread tracking: each read receipt is sent at most once, survives restarts, and stays in sync with your phone.

### What's Next
- A release with the bundled `whatsapp-rust` library updated to v0.9.0 (already pushed).
- Support for calling.
- Sending stickers.
- More reliable number and chat type resolution.
- Full support for polls and other interactive messages.

## Project Structure

| Folder | Responsibility |
|--------|----------------|
| [`svelte-frontend/`](svelte-frontend) | The UI. Calls the backend with `invoke()`, listens for `wa://` events, and keeps chats and messages in Svelte stores backed by IndexedDB. |
| [`src-tauri/`](src-tauri) | The Tauri backend. `session.rs` manages the WhatsApp session, `commands/` holds the IPC commands, and `bridge.rs` forwards library events to the UI. |
| [`rust-backend/`](rust-backend) | A vendored copy of the external [`whatsapp-rust`](https://github.com/oxidezap/whatsapp-rust) library, which handles the WhatsApp protocol. See its own [README](rust-backend/README.md) for details. |

There is no HTTP server in between; everything goes through Tauri's IPC.

## Quick start

To build from source, you need:
- [Node.js](https://nodejs.org)
- Rust via [rustup](https://rustup.rs) (it picks up the pinned nightly from `rust-toolchain.toml`)
- The [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS

```bash
make setup     # install the Tauri CLI + JS deps (once)
make run       # tauri dev — compiles the backend and opens the app
```

On first launch, the app boots the default WhatsApp session and shows a QR code to link a device (WhatsApp → Linked Devices). If the code expires, restart the app to get a new one.

The GIF picker needs a [KLIPY](https://klipy.com/developers) API key. Copy `svelte-frontend/.env.example` to `svelte-frontend/.env` and fill it in before running or building; everything else works without it.

### Other commands

```bash
make mock      # the real app on a mock backend (no WhatsApp connection)
make mock-web  # frontend only, in a browser with mock data
make build     # build the release bundle for your OS
make fmt       # cargo fmt for the Tauri backend
make clippy    # cargo clippy for the Tauri backend

npm --prefix svelte-frontend run check   # type-check the frontend
npm --prefix svelte-frontend run test    # run the frontend unit tests
```

## Known Issues

- **Number resolution is unreliable** — mapping a chat/sender to its real phone
  number (LID ↔ phone-number unification) does not always resolve correctly, so
  some contacts may show a short placeholder like `~1234` instead of a phone
  number or saved name until the mapping is learned.
- **Chat type resolution is unreliable** — distinguishing chat types (individual
  vs. group vs. newsletter/broadcast) is not fully reliable yet, so a chat may
  occasionally be classified or rendered as the wrong type.
- **Sending stickers is not implemented** — received stickers work, but the
  WhatsApp Web API makes it quite complicated to parse sticker information, so
  sending is to be added later.
- **Some message types are only partly supported** — polls, business messages,
  contact cards, and locations are shown as plain text, so you can't vote or tap
  buttons. Types that aren't handled yet are hidden instead of showing up as
  [other].
- **macOS: "app is damaged and can't be opened"** — the `.dmg` is not yet
  notarized with an Apple Developer ID (the CI ships it ad-hoc signed). macOS
  Gatekeeper quarantines downloaded unsigned apps. After dragging the app to
  `/Applications`, clear the quarantine flag once:
  ```bash
  xattr -cr /Applications/whatsvelte-rust.app
  ```
  Then open it normally. (Alternatively: right-click the app → **Open** →
  **Open** on the warning dialog.) Windows and Linux builds are unaffected.

## Documentation Reference
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) - System architecture overview.
- [`docs/phase-1-api-surface.md`](docs/phase-1-api-surface.md) - Backend IPC & Library Mapping.
- [`docs/phase-2-frontend.md`](docs/phase-2-frontend.md) - Frontend design and component structure.
- [`graphify-out/GRAPH_REPORT.md`](graphify-out/GRAPH_REPORT.md) - Generated knowledge graph report of the codebase (includes `rust-backend/`).

## Notes

I know some people are against Webviews and Tauri in general, but this app was made to cover the basic functionality of WhatsApp Web, which simply takes too much memory at idle, and running it in a Chromium based browser is overkill.

I noticed there was no directly available alternative that didn't wrap the same resource-hungry web app in smaller and smaller Webviews, while the underlying bloat, memory leaks, and lag all stayed the same, if not slightly better. So I made this to stay open as I do other resource intensive tasks, since a simple messaging app taking up most of my usable, precious memory is simply annoying. I wanted to be able to stay connected without having to open my phone every time.

There is a way to make this better without Webviews or Tauri, by using the same whatsapp-rust backend with a Rust-native [Slint](https://slint.dev) application. It's already underway in [a branch](https://github.com/ravesandstorm/whatsvelte-rust/tree/refactor/slint-client-migrate), but I'm keeping it for a future project, once I completely understand how to make this app work with the current stack and backend. The Slint app has fewer features, since it runs natively and doesn't come with the bundled video and audio libraries that a Webview does. That means ditching that functionality in exchange for barebones, very low RAM usage, which I'm not ready to do for this project yet.

After some basic testing, I've come to the conclusion that this app takes up to 50 times less memory than WhatsApp Desktop at idle, with more rigorous testing to be done later.

|                |Startup RAM|RAM Under Load<br>(Rapid Scrolling)|Idle RAM|
|----------------|-----------|--------------------------|--------|
|WhatsApp Desktop|1.6 GB     |2 GB                      |1 GB    |
|WhatsApp Web    |1 GB       |1.2 GB                    |> 600 MB|
|This App        |300 MB     |500 MB                    |< 100 MB|

The release version on Windows takes as little as 20 MB of memory at idle!

*These numbers are from June 2026, before the memory improvements in v1.3.0.*

Feel free to try it out, any feedback is appreciated.
Star the repo if you like it!

## Attribution
Backend library: [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust)
