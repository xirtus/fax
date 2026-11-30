# Project Fax for SexOS

Project Fax is a native x86-64 SexOS window with Candy Lavender project navigation, shared rooms, threads, direct messages, and live worker status. Open a project or room from the left rail. Select a worker in the team list to open a DM. Use **Thread** beside a shared message to open its existing thread or create one. Enter sends a message. Page Up and Page Down move through the transcript, and F5 refreshes it. Drafts stay available when you switch rooms during the current session.

Open **Logs** or press **Ctrl+L** to follow a project’s current serial capture. Pick a stream, search for a phrase, or use **Page Up** and **Page Down** to browse records. **Latest** or **F5** resumes the live tail. **Escape** returns to the room and its draft. Project administration, attachments, code reviews, and device controls are available in the browser workspace.

## Build

Use a SexOS checkout with the current `sex-app`, `sex-fetch`, and Candy UI SDK crates. Install the nightly and `rust-src` named by that checkout’s `rust-toolchain.toml`. Put Python 3 and `llvm-readelf` on your path.

```sh
native/sexos/build.sh /path/to/sexos
```

The script creates an external Cargo workspace, uses the provided target specification, and runs the SexOS loader’s executable-segment scanner. The source SDK checkout stays untouched. The default output is `native/sexos/out/project-fax`. Supply a second path to change the output or set `FAX_SEXOS_TARGET_DIR` to reuse compiled dependencies.

## Build a signed release

Use the SexOS SDK’s `tools/sexpkg` and a publisher’s local Ed25519 seed file containing 64 hex digits. Keep the seed on the signing host.

```sh
native/sexos/package.sh build /path/to/sexos 0.1 /secure/path/fax-publisher.key
```

The script runs the native build and loader scanner, then signs and verifies the package with the SDK’s `sexpkg` and pinned Rust dependencies. It writes `project-fax-0.1.sexpkg`, `publisher.pub`, `sexos-store.txt`, and `sexos-store.sig` to `native/sexos/out/packages/project-fax-0.1`. Supply a new output directory outside the source checkouts or under `native/sexos/out` as the last argument. The executable installs as `/bin/project-fax` and requests the network grant. Set `FAX_SEXOS_TARGET_DIR` to reuse the host package tool and compiled native dependencies.

## Verify and install

Verify the publisher’s public key through an independent trusted channel. Save that key as 64 hex digits in a local file and verify the package with it.

```sh
native/sexos/package.sh verify /path/to/sexos /trusted/fax-publisher.pub /downloads/project-fax-0.1.sexpkg
```

For a direct installation, use the full public key from the trusted file in Spindle. `pkg check` reports the package without installing it.

```text
pkg trust PUBLISHER_PUBLIC_KEY
pkg check /path/to/project-fax-0.1.sexpkg
pkg graft /path/to/project-fax-0.1.sexpkg
run project-fax
```

For Patchwork distribution, serve the release directory over HTTPS. Add its directory URL and the independently verified publisher key in Patchwork’s **Repositories** page or Spindle. SexOS verifies the catalog with the key assigned to that repository. For upgrades, keep the same repository URL and publisher key and increase the package version.

```text
pkg repo add fax https://packages.example.com/fax/ PUBLISHER_PUBLIC_KEY
store refresh
store get fax/project-fax
run project-fax
```

## Connect

Make Fax reachable from SexOS through an HTTPS reverse proxy whose certificate the system trusts. Keep the Node hub on loopback behind that proxy. The client accepts the proxy’s HTTPS origin or its `/api` URL.

Approve the network grant when SexOS asks on the first run of the grafted package. If you placed the executable directly in a development image, launch it explicitly with `run +net project-fax`.

Enter the Fax HTTPS address. If the host has [Leeloo Passport pairing](../../integrations/leeloo/README.md) enabled, choose **Leeloo sign-in** and approve the displayed code for an enrolled project in a Passport browser session. Otherwise enter an access token. For a single-project session, use a short-lived grant with the `chat` role. For a room roster across several projects, use a dedicated account with the `chat` role in those projects. Enter the token in the masked field. The app keeps it in session memory and clears it on sign-out. It uses the SexOS network service for certificate validation and sends credentials only after TLS is established. It follows no redirects and does not fall back to HTTP.

The client asks for the hub’s chat-only state projection on a four-second interval. It caps decoded HTTP replies at 5 MiB, and it does not automatically retry writes. If a message send loses its response, refresh the room to check whether the hub received it before sending again.
