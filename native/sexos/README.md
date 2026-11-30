# Project Fax for SexOS

Project Fax is a native x86-64 SexOS window with Candy Lavender project navigation, shared rooms, threads, direct messages, and live worker status. Open a project or room from the left rail. Select a worker in the team list to open a DM. Use **Thread** beside a shared message to open its existing thread or create one. Enter sends a message. Page Up and Page Down move through the transcript, and F5 refreshes it. Drafts stay available when you switch rooms during the current session.

The browser workspace handles project administration, attachments, code reviews, and operations. This client covers conversation and presence.

## Build

Use a SexOS checkout with the current `sex-app`, `sex-fetch`, and Candy UI SDK crates. Install the nightly and `rust-src` named by that checkout’s `rust-toolchain.toml`. Put Python 3 and `llvm-readelf` on your path.

```sh
native/sexos/build.sh /path/to/sexos
```

The script creates an external Cargo workspace, uses the provided target specification, and runs the SexOS loader’s executable-segment scanner. The source SDK checkout stays untouched. The default output is `native/sexos/out/project-fax`. Supply a second path to change the output or set `FAX_SEXOS_TARGET_DIR` to reuse compiled dependencies.

## Connect

Make Fax reachable from SexOS through an HTTPS reverse proxy whose certificate the system trusts. Keep the Node hub on loopback behind that proxy. The client accepts the proxy’s HTTPS origin or its `/api` URL.

After placing the executable in your development image or using your existing SexOS application installation path, launch it with a network grant.

```text
run +net project-fax
```

Enter the Fax HTTPS address and an access token. For a single-project session, use a short-lived grant with the `chat` role. For a room roster across several projects, use a dedicated account with the `chat` role in those projects. Enter the token in the masked field. The app keeps it in session memory and clears it on sign-out. It uses the SexOS network service for certificate validation and sends credentials only after TLS is established. It follows no redirects and does not fall back to HTTP.

The client asks for the hub’s chat-only state projection on a four-second interval. It caps decoded HTTP replies at 5 MiB, and it does not automatically retry writes. If a message send loses its response, refresh the room to check whether the hub received it before sending again.
