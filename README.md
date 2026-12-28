# sbm

[![CI](https://github.com/chendesheng/sbm/actions/workflows/ci.yml/badge.svg)](https://github.com/chendesheng/sbm/actions/workflows/ci.yml)

A small manager for [sing-box](https://github.com/SagerNet/sing-box), with a CLI and a native macOS menu bar app, written in TypeScript and compiled to native code with [ScriptC](https://scriptc.dev). Linux uses systemd, macOS uses launchd, and Windows runs sing-box as an ordinary user process.

## Use an existing sing-box

On Linux, macOS, and Windows, `sbm start --config <file>` can run an existing sing-box directly. To select it without starting it, use `sbm install`. On a fresh setup sbm searches absolute directories on PATH for `sing-box` (Windows: `sing-box.exe`) and checks its version locally. It also checks the usual Homebrew locations on macOS and system binary directories on Linux. Linux system-service commands use sudo's PATH.

sbm remembers the executable's path, so later commands and boot startup use the same installation. Package updates at that path take effect on the next core restart. For an external core, `sbm upgrade` exits with an error and you upgrade through the original installer. A mismatched `install --version` reports the installed version. Existing sbm-owned installations retain their managed upgrade behavior. If no executable is found on a fresh installation, `sbm install` downloads the official core.

## Omarchy / Arch Linux (x86-64)

Copy `sbm-linux-x64` to the Omarchy machine. From the directory containing the binary, run:

```sh
sudo install -m 0755 ./sbm-linux-x64 /usr/local/bin/sbm
sudo pacman -S --needed sing-box
sbm start --config /path/to/your/config.json
sudo sbm status
```

Use a Linux-compatible sing-box configuration. The system service can open a TUN device. `sbm enable` enables startup at boot, and `sbm disable` turns boot startup off. `sbm exit direct` selects local internet access. `sbm exit office` sends unmatched internet traffic through W77 using the profile's existing sing-box Tailscale mesh outbound. On a profile connected to the VPS panel, choose `sbm exit dmit`, `sbm exit japan`, or `sbm exit la` to use the corresponding VPS exit. `sbm stop` stops the process entirely and keeps boot startup unchanged.

The core, config, and logs live in the private, root-owned `/var/lib/sbm` directory. Verified downloads are cached in `/var/cache/sbm`. Commands that manage these files request sudo. Plain `sbm status` can read systemd state, and `sudo sbm status` can also read the installed version and routing mode. Config backup and restore use the Arch `zip` and `unzip` packages.

Build natively on Linux with Bun, Node.js 24+, and a C toolchain (`base-devel` on Arch):

```sh
bun install --frozen-lockfile
bun run build
./dist/sbm --version
```

To cross-build on macOS with Zig on `PATH`, run:

```sh
mkdir -p .runtime/linux-x64
npm pack @scriptc/runtime-linux-x64-gnu@0.4.7 --pack-destination .runtime
tar -xzf .runtime/scriptc-runtime-linux-x64-gnu-0.4.7.tgz -C .runtime/linux-x64 --strip-components=1
SCRIPTC_TARGET=x86_64-linux-gnu.2.34 SCRIPTC_RUNTIME_PACK="$PWD/.runtime/linux-x64" \
  bun scripts/build.mjs src/cli.ts dist/sbm-linux-x64
```

## Windows user mode

The Windows port deliberately avoids the Windows Service Control Manager, `ProgramData`, TUN, and elevation. sing-box runs with the invoking user's token, so sbm never needs an administrator password or a UAC prompt. A Windows sing-box configuration should therefore use proxy inbounds (such as `mixed`, `socks`, or `http`) rather than a TUN inbound, which still requires administrator rights.

Managed state lives under `%LOCALAPPDATA%\sbm`:

| Path | Purpose |
| --- | --- |
| `bin\sing-box.exe` | Official core executable |
| `config.json` | Last successfully applied configuration |
| `logs\stdout.log`, `logs\stderr.log` | Captured core output |
| `run.json` | PID and image name of the detached core |
| `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\sbm-sing-box.vbs` | Hidden sign-in launcher written by `enable` |

`install` selects the official `sing-box-<version>-windows-amd64.zip` release, verifies its published SHA-256 digest, and extracts `sing-box.exe` with the built-in `tar.exe`. `start` launches the core detached, records its PID, and keeps the CLI non-blocking. `exit` changes routing through the prepared Clash API without restarting the core. `stop` terminates the detached core. `enable` writes a hidden `wscript` launcher to the user's Startup folder, so "boot startup" begins at sign-in; `disable` removes it. Updating a running core stops and restarts only the invoking user's process, without authorization.

The official archive also ships `libcronet.dll`; sbm currently installs only `sing-box.exe`. A configuration that uses the bundled cronet outbound must copy that DLL into `bin\` beside the core.

Not ported yet: configuration backup/restore (which still uses `zip`/`unzip`), the menu bar app, and administrator/TUN mode. Backup and restore fail with an explicit message on Windows; the other two are unavailable. Windows arm64 also runs through the x64 build, because ScriptC currently targets Windows x64 only.

To cross-compile the CLI from macOS or Linux, fetch ScriptC's Windows runtime pack and set the target. Linking uses zig, so it must be on `PATH`:

```sh
npm pack @scriptc/runtime-win32-x64-msvc@0.4.7
tar -xzf scriptc-runtime-win32-x64-msvc-0.4.7.tgz
SCRIPTC_TARGET=x86_64-windows-gnu SCRIPTC_RUNTIME_PACK="$PWD/package" \
  bun scripts/build.mjs src/cli.ts dist/sbm.exe
```

Windows release binaries are cross-compiled on macOS. ScriptC 0.4.7's native Windows compiler currently overflows its stack while compiling this codebase, so CI runs the Windows platform tests natively but builds the executable from macOS.

## Build and install the macOS CLI

Install Bun for dependency installation, builds and source tests, Node.js 24 or later for ScriptC's npm installer, and the Xcode Command Line Tools (`xcode-select --install`), then:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
mkdir -p "$HOME/.local/bin"
install -m 755 dist/sbm "$HOME/.local/bin/sbm"
```

The compiled executable requires neither Bun nor Node.js on the target machine. ScriptC links its own native support code, with no JavaScript engine. Released macOS binaries target Apple Silicon. Add `~/.local/bin` to your `PATH` if necessary; installing the CLI there needs no sudo.

## CI and releases

CI typechecks, runs `bun run test:source`, builds the menu bar app and macOS CLI on arm64, cross-builds the Windows CLI from macOS, and runs the Windows platform tests natively.

Pushing a `v*` tag whose number matches `package.json` runs the release workflow. Keep the version printed by `sbm --version` in `src/cli.ts` in sync with `package.json`; the release build refuses a mismatch. It builds and publishes:

| Asset | Platform |
| --- | --- |
| `sbm-macos-arm64` | CLI for macOS 14 or later on Apple Silicon |
| `sbm-macos-arm64.dmg` | Menu bar app for macOS 14 or later on Apple Silicon |
| `sbm-linux-x64` | x86-64 Linux with systemd, including Omarchy |
| `sbm-windows-x64.exe` | Windows 10/11 x64 |
| `SHA256SUMS` | SHA-256 checksums for the three CLIs and the DMG |

The macOS CLI and app use ad-hoc signatures. Gatekeeper may ask for confirmation because they are distributed without Apple notarization. The Windows binary is unsigned and may trigger a SmartScreen prompt.

```sh
# macOS Apple Silicon
curl -LO https://github.com/chendesheng/sbm/releases/latest/download/sbm-macos-arm64
chmod +x sbm-macos-arm64
xattr -d com.apple.quarantine sbm-macos-arm64 2>/dev/null || true
./sbm-macos-arm64 --version
```

On Windows, download `sbm-windows-x64.exe`, verify it against `SHA256SUMS`, and put it on `PATH`. The full `bun test` suite compiles the native fixtures as well; `bun run test:source` runs the faster source-only suite used by CI.

## Menu bar app

Set up the core and a saved configuration with the CLI first. Open `sbm-macos-arm64.dmg` and drag `sbm.app` into Applications.

To build the app from source and install it in your user Applications folder:

```sh
bun run build:app
mkdir -p "$HOME/Applications"
ditto dist/sbm.app "$HOME/Applications/sbm.app"
open "$HOME/Applications/sbm.app"
```

The app requires macOS 14 or later and the same build dependencies as the CLI. It is locally ad-hoc signed. No Node.js, Bun, or separate JavaScript engine is needed to run it.

The menu bar uses a monochrome paper-plane icon. The header shows the installed sing-box version and the process state. Green means running, red means stopped, and yellow means checking or waiting. The green dot stays on when **Direct** is selected.

| Control | What it changes |
| --- | --- |
| Top-right switch | Starts or stops sing-box with macOS administrator authorization. Stopping disconnects private routes and leaves boot startup unchanged. |
| **Exit → Direct** | Sends internet traffic directly from this computer. Keeps private routes active and leaves the shared VPS exit unchanged. |
| **Exit → Office** | Uses W77 over Tailscale for traffic left after the normal rules. Configured LAN and China direct routes stay active. The shared VPS exit stays unchanged. |
| **Exit → DMIT direct**, **Japan**, or **Los Angeles** | Routes through the VPS. Changing its exit affects other clients on the same VPS. |
| **WPS tunnel** | Controls the remote tunnel and its boot setting independently of the exit. |

The **VPS** group stays visible. With **Direct** or **Office** selected, **Exit** and **WPS tunnel** still work over the private route. Stopping sing-box disables these controls until the core runs again. Opening or quitting the app leaves the service and routing unchanged. Reopen the menu to see changes made with the CLI.

The VPS client uses the existing HTTP panel from `xray-setup` over the authenticated private Xray route. If the profile maps `vps.internal` to an IPv4 address in a DNS hosts server, the app uses that address on TCP port 8787. Otherwise it uses `http://vps.internal`. With both the numeric address and an explicit outbound for `vps.internal`, direct routing setup keeps just that address and port on the configured VPS outbound. Older profiles missing this exception need one authorized restart to add it.

The app checks VPS status when sing-box starts and each time the menu opens while the core is running. After requesting a VPS exit, sbm checks its status until the server confirms the change or the wait times out. There is no periodic polling while idle. The checkmark shows the applied exit. Local **Direct** and **Office** stay available when the panel is unreachable. DMIT direct retains the panel’s OpenAI-via-Japan routing.

The **WPS tunnel** switch updates immediately. The app sends one request at a time, keeps the latest selection, and ignores stale replies. A failed change restores the last confirmed setting and displays an error. The WPS setting is shared by all VPS clients. Each write uses the selected endpoint’s exact Origin and a fresh CSRF token. The app uses JavaScript `fetch` and never follows panel redirects or automatically retries writes.

For an sbm-managed core, each menu opening checks for updates in the background using the [same release channel as `sbm upgrade`](#core-downloads). For an external core, the app skips the release check and hides the upgrade item. The update item stays hidden during the check and appears as **Upgrade to {version}** only when a newer version is available. It stays hidden when the installed core is up to date or the check fails; failed checks retry on the next opening. The service switch and Exit submenu stay available during the check. Clicking the upgrade item installs the displayed release. During download the item is disabled and displays **Upgrading (42%)**, or a received byte count when the server gives no total size. It continues updating with the menu open, and opening the menu during an upgrade preserves its progress display. Checksum verification, executable-version verification, and saved-config validation finish before any administrator request. A stopped core is replaced without elevation and stays stopped. Upgrades preserve the selected routing mode. A running upgrade requests native macOS authorization only for activation/restart, with rollback on failure. Cancelling the password dialog leaves the operation unapplied. Operation errors use native alerts; no terminal is opened.

The AppKit menu is a small Objective-C bridge called through ScriptC's C FFI. A native `node:worker_threads` worker runs the shared TypeScript service, download, and install modules so AppKit's menu tracking loop cannot stall downloads. A bundled, short-lived `sbm-control` executable uses the same modules for authorized service changes. The app never invokes the sbm CLI and never migrates legacy storage automatically.

For a safe UI preview, run `dist/sbm.app/Contents/MacOS/sbm --demo`. It simulates status, upgrade progress, all five exits, and the service and WPS switches without touching local or VPS services. `--ui-check` checks progress and VPS controls during native menu tracking and exits automatically; `--worker-check` checks compiled worker/FFI startup without opening a menu.

### Native compiler

ScriptC **0.4.7** is pinned as a development dependency. Its required postinstall script is listed in Bun's `trustedDependencies`; it installs the compiler entry point from the platform-specific optional dependencies. Keep optional dependencies and install scripts enabled. `bun run build` runs the build driver with Bun, invokes the native compiler and writes `dist/sbm`. The driver uses Apple's system toolchain on macOS so an unrelated Clang installation cannot select a stale SDK. Set `SCRIPTC=/absolute/path/to/scriptc` to use a standalone compiler instead.

ScriptC is experimental. This port was verified on macOS arm64 with ScriptC **0.4.7** and TypeScript **5.9.3**. The runtime source uses Node APIs; Bun is used for build tooling, source development and unit tests.

## Commands

```sh
sbm install                       # Install latest stable sing-box, without starting it
sbm install --version 1.14.4      # Select a specific version (including a downgrade)
sbm upgrade                      # Upgrade an sbm-managed core
sbm start --config /path/to/config.json
sbm start                        # Use the saved copy; already running is a successful no-op
sbm status                       # Version, PID/state, boot setting, config/log locations, cache folder and size
sbm exit direct                  # Use local internet access and keep private routes
sbm exit office                  # Route internet traffic through W77 using sing-box Tailscale
sbm exit dmit                    # Use the DMIT VPS directly
sbm exit japan                   # Use the Japan exit on the VPS
sbm exit la                      # Use the Los Angeles exit on the VPS
sbm stop                         # Stop the running core; keep the boot startup setting
sbm enable                       # Enable boot startup; do not start now
sbm disable                      # Disable boot startup without stopping the core
sbm config route list [--priority]
sbm config route add --ip 192.0.2.1 --outbound direct
sbm config route add --domain example.com --outbound direct
sbm config route add --domain_suffix example.com --outbound direct
sbm config route remove --ip 192.0.2.1 --outbound direct
sbm config backup --file /path/to/sbm-backup.zip
sbm config restore --file /path/to/sbm-backup.zip
```

`status`, route listing/editing, and configuration backup run without sudo. The core and managed data belong to your user under `~/Library/Application Support/sbm/`. Installing or updating a stopped core also needs no sudo; updating a running core requests authorization to restart the system service. A same-version install does not request authorization. Run commands without a `sudo` prefix so downloads remain unprivileged. Progress messages identify each stage; downloads use the shared streaming JavaScript downloader instead of a curl subprocess.

On macOS, starting or stopping the system service, setting up direct routing for the first time, changing boot registration, and restoring a backup request administrator authorization when needed. After setup, exit changes need no elevation. Repeating `start` on a running service leaves routing unchanged. A `stop` on an already-stopped service and an already-disabled `disable` return without elevation. Cancelling authorization leaves the requested operation unapplied. Boot startup defaults to disabled. There is no `logs` command.

`start` **never** installs or upgrades a core. For a downloaded core, run `install` first. The first start requires `--config`; afterwards plain `start` uses the saved configuration. With `--config`, sbm validates an exact snapshot, saves it as `config.json`, and restarts a running instance. It always manages one instance. The source file remains untouched; later source edits require another `start --config`. Invalid configurations leave the running service unchanged. Failed startup restores the previous config and previous active state; a rollback failure is reported explicitly.

### Choosing an exit

Use `sbm exit direct|office|dmit|japan|la` while sing-box is running. `sbm status` reports the process state and PID separately from the exit. It reports **Direct** or **Office** for local exits and checks the VPS exit for profiles with a numeric panel address. The exit is inactive while the service is stopped.

`sbm exit direct` changes only this computer. The three VPS choices require a reachable panel. They read the shared exit first and only request a change when needed. If the panel already uses the requested exit, sbm restores local routing without another server write. If the VPS cannot confirm the requested exit, sbm leaves local routing unchanged.

`sbm exit direct` keeps sing-box and its TUN interface running and sends internet traffic directly. Configured routes for the internal `100.96.0.0/24` network stay active ahead of the direct override. Configured `hosts` records remain available. Other names use local DNS unless an explicit private DNS rule takes precedence. Proxy-only destinations may be unreachable in direct mode. Choosing a VPS exit restores the previous routing mode. Routing changes close existing internet connections so clients reconnect using the selected route. Profiles with a dedicated panel route keep panel connections open.

`sbm exit office` is a local exit and never changes the shared VPS exit. It selects the `sbm-office` clash mode and routes internet traffic to the existing `mesh-tailscale` outbound: the authenticated local SOCKS connection into the user's sing-box Tailscale mesh. Its managed prefix starts with `{ "clash_mode": "sbm-office", "port": 53, "action": "hijack-dns" }`, repeats the private-route, private-DNS-policy and numeric-panel exceptions used by Direct, and leaves the normal rules in their existing order. The very last rule is `{ "clash_mode": "sbm-office", "action": "route", "outbound": "mesh-tailscale" }`. It sends only unmatched TCP and UDP traffic to W77. Specific routes, rejections, managed direct lists and configured `ip_is_private`, `geosite-cn` and `geoip-cn` rules take precedence. An earlier unconditional route or reject also takes precedence. Other modes retain the original `route.final`. W77 must accept that traffic only from Pro's Tailscale source `100.124.118.62` and terminate it only in a loopback-bound exit inbound; the final connection uses W77's ordinary network path from `192.168.8.77`. DNS is unchanged: the normal DNS rules still choose private or local resolvers; DNS is not sent to W77. Office routes require an existing non-direct outbound named `mesh-tailscale`; configuration is rejected with an explicit error when it is missing.

For profiles with an explicit exact-domain `magicdns` policy before the managed DNS block, keep the matching resolve and reject rules and individual Tailscale IPv4 routes mirrored in the direct routing block. With an explicit `internal-lan-domains` policy through `private-dns` there as well, mirror the internal resolver, LAN rule set and `192.168.2.0/24` routes. The manager checks the copies against normal rules in order. Keep the entire mode block together, starting with the DNS hijack and ending with the direct override. On these MagicDNS profiles, exit changes reset internet connections individually and preserve private sessions. A profile restart can still interrupt all sessions.

Office uses a separate `sbm-office` prefix with the same copied private-route, private-DNS-policy and panel entries. When a current Direct block is recognized, Office is inserted immediately after it; for an older or noncanonical Direct block, the Office prefix is inserted at the start without rewriting the existing rules. Both layouts are validated against the normal rules in order. Switching between Direct and Office keeps the original saved resume mode, and choosing a VPS exit restores that mode.

Profiles missing managed host-record, private route, or panel rules need one authorized restart on the next `sbm exit direct` to add the missing rules. Host-record preservation prevents new negative answers for configured host records; it does not remove failures already cached by the operating system or browser, or preserve names available only from private upstream DNS.

To keep a private zone using its authoritative server in direct mode, place an explicit DNS rule **before** the managed `sbm-direct` DNS block in the prepared configuration, then apply it with `start --config`. For example, `{ "domain_suffix": ["devices.example"], "action": "route", "server": "private-dns" }` keeps the device inventory on that DNS server. The resolver must have a working transport in direct mode (such as an explicit `detour` through an existing tunnel). This is a DNS exception: other DNS queries and application traffic still use direct routing. sbm preserves these preceding DNS rules during later setup upgrades; no device-name/IP list is copied into the client.

On an unprepared profile, the first `sbm exit direct` prepares the saved JSON configuration and restarts the service once with administrator authorization. Setup adds highest-priority mode rules, copies configured route rules covering `100.96.0.0/24` into that block ahead of the direct override, adds a direct outbound with a local DNS resolver, and creates a loopback-only Clash API protected by a secret. Existing controller addresses must bind to `127.0.0.1` or `::1`; an existing secret is preserved. The previous configuration is retained in `config.json.previous`. Later routing changes use the API with a timeout, verify the applied mode, and never fall back to stopping the service when the API fails. Importing a different configuration may require setup again. JSONC configurations must first be converted to JSON to enable direct routing.

On a new profile or one with the old contiguous Office block, run `sbm exit office` once to authorize a restart. For an exact match to the older layout, sbm moves only its Office fallback to the end. It preserves Direct, the original return mode and normal rules. Custom conflicting Office entries require manual review. Subsequent selections use the routing controller without a restart.

`enable` and `disable` only change boot registration. `stop` terminates the running core and leaves boot registration unchanged. Across a restart, the routing mode follows the sing-box mode cache settings. Select the desired VPS exit to return to configured routing.

### Core downloads

The menu and `sbm upgrade` follow the installed sing-box version. Stable installations and fresh downloads use the latest stable release. A beta installation such as `1.15.0-beta.6` checks for newer numbered betas and stable releases in the same `1.15.x` series. For example, `beta.10` is newer than `beta.9`, and `1.15.0` takes precedence over any `1.15.0-beta.N`. After installing a stable version, subsequent checks follow stable releases.

Automatic checks skip drafts, unpublished tags, and older versions. To switch series or install a specific version, use `sbm upgrade --version <version>`. Opening the menu only checks for updates. The download starts when you choose **Upgrade**.

When a download is needed, `install` and `upgrade` look up the official release through GitHub's API, stream the native macOS archive using JavaScript fetch, verify its published SHA-256 digest and reported core version, and check the saved configuration before replacing the core. Downloads and redirects must use HTTPS, with timeouts and partial-file cleanup. Releases without a published SHA-256 digest are rejected. The same installed version leaves the service and installed files unchanged. Release metadata is checked each time, but a checksum-valid cached archive is reused without downloading the binary again. A running service is restarted after replacement; a stopped service stays stopped, and direct routing mode is retained across a running upgrade. Failed activation restores the previous binary and active state. Downloads and validation occur before stopping the old core. After sudo, installation rechecks a private snapshot of the archive and validates the saved configuration before replacing anything. Cancelling sudo removes the temporary handoff files and leaves managed state unchanged; the verified archive stays cached for the next attempt. Network/API rate-limit failures leave the installation unchanged. No GitHub token is required or read.

Concurrent mutating commands wait for a filesystem lock for up to 30 seconds. After an abrupt CLI termination, the error identifies the lock directory and its `pid` file; confirm no sbm operation is still running before removing a stale lock.

## Managed direct routes

`sbm config route` manages two sing-box source-format JSON files: `direct.json` and `direct-priority.json` under `~/Library/Application Support/sbm/`, without sudo. The applied sing-box configuration must define local rule sets referring to these files and route them to `direct` in the desired order. Provision both files and apply that configuration before using these commands; sbm does not automatically rewrite arbitrary routing configurations. Lists are independent: use `--priority` to select the high-priority file. The `--outbound` option currently accepts only `direct`.

`--domain` is an exact match, `--domain_suffix` matches the domain and subdomains, and `--ip` accepts an IP address or CIDR. Each add or remove takes exactly one match option. Addresses without a prefix become `/32` or `/128`. Duplicate additions are no-ops; removing a missing entry reports an error. Commands serialize changes and atomically replace the selected file with private permissions. sing-box reloads local rule sets when modified; no service restart is issued. Direct takes precedence over these lists. Office and VPS exits apply them in their normal order. Installing or applying the main configuration and its rule-set references is a separate operation.

## Download cache

`sbm status` runs without sudo and prints the invoking user's cache folder and its total regular-file size, including nested entries, in readable units and exact bytes. A missing cache reports `0 B`; symbolic links are not followed. An explicit `sudo sbm status` still reports the original user's cache. Service state remains available when private data belongs to another user or has not yet been migrated; inaccessible fields report unavailable.

Verified core archives are kept in `~/Library/Caches/sbm/<release-and-architecture>/<sha256>.tar.gz`. Installation checks the release metadata, reuses a matching checksum-valid archive, and verifies its executable version. Authorization is requested only when activation needs a service restart or a legacy storage migration. Missing or corrupt archives are streamed into exclusive private temporary files; the app receives incremental byte counts for progress. Cache entries are keyed by version, architecture, and published checksum so changed releases cannot reuse stale bytes. Partial downloads are never promoted to completed cache entries. The cache survives cancelled sudo requests and installation failures. Remove this directory to clear it; this does not affect the installed core or saved configuration.

## Configuration, assets, and logs

The core and managed data are stored under the service owner's `~/Library/Application Support/sbm/`:

| Path relative to that directory | Purpose |
| --- | --- |
| `bin/sing-box` | Official core executable |
| `bin/sing-box.previous` | Core predating the last replacement |
| `config.json` | Last successfully applied configuration |
| `config.json.previous` | Configuration predating the last replacement |
| `logs/stdout.log`, `logs/stderr.log` | Captured service output |

The directory is user-owned and private (`0700`); configurations, backups, and standard service logs use mode `0600`. Privileged operations return ownership of managed files to that user. Read the standard logs without sudo using the absolute paths printed by `sbm status`, for example `tail -f '<stderr path>'`. Configuration contents are never printed by sbm, although core diagnostics can contain destination details.

On macOS, SBM checks each standard log at launch and every minute while the service runs. At 20 MiB it snapshots the log, truncates it in place, and keeps two compressed archives (`.1.gz` and `.2.gz`). Files can exceed the threshold between checks, and entries written between the snapshot and truncation can be missed. An existing service picks up rotation at its next restart with the new SBM build. Windows appends to the standard logs. If plain JSON sets `log.output`, status also reports that separately managed file.

Only `service.plist` and `owner.json` remain under the root-owned `/Library/Application Support/sbm/`. The owner record identifies the one user and data directory associated with the system service; sudo resolves that same directory instead of switching to root's home. Other users can read basic service status, but configuration commands must run as the owner or root. The root service intentionally trusts that user's executable and configuration.

Existing installations migrate once when the next operation other than status needs the managed files. The migration requests administrator authorization, stops a running service, moves its binary/config/assets/logs/cache into the user's Library, updates absolute paths under the old managed directory in the saved and previous JSON/JSONC configurations, updates service definitions, and restarts only a previously running service. Relative paths continue to resolve against the managed directory. Destination collisions fail before stopping; validation or startup failures attempt to restore the original files and service state. Status never triggers migration or requests sudo. No existing files at the destination are overwritten.

Migration interrupts sing-box while it moves the files. Authorize it with local access or an independent connection; a remote session that relies on sing-box can disconnect and may require manual reconnection.

The system service label is `io.github.chendesheng.sbm.sing-box`. Boot registration is `/Library/LaunchDaemons/io.github.chendesheng.sbm.sing-box.plist`. Sing-box runs as root for TUN support, with the managed directory as its working directory. Existing absolute paths are preserved. Relative asset/cache/log paths resolve against the managed directory, **not** the original configuration's directory. Copy required local rule sets, certificates, and other private assets there yourself, or use suitable absolute paths. Only the JSON is imported. Remote rule-set download/update behavior belongs to the supplied sing-box configuration; sbm adds its dedicated direct routing rules during setup but does not manage rule-set subscriptions.

[`examples/config.json`](examples/config.json) is a credential-free, loopback-only mixed proxy with direct outbound on port 19878 and an `error` log level. It is useful for checking service operation and does not configure a VPN or your private network. A valid configuration and stable process do not prove remote destinations, DNS, TUN routing, or private peers work.

Do not activate competing TUN configurations concurrently. sbm does not stop v2rayN, alter system-proxy settings, or migrate identities. Only explicit VPS exit selections in the menu or CLI change the shared exit. The WPS switch changes the remote tunnel.

## Configuration backup and restore

`sbm config backup --file /path/to/backup.zip` creates one ZIP containing the saved configuration, its previous copy if present, managed route lists, other regular files under the managed directory, and the boot-startup setting. The ZIP contains credentials in plaintext and is created with mode `0600`; keep it somewhere private. An existing output file is not overwritten. The core binary, generated service definition, logs, download cache and default runtime `cache.db` are not included. Remote rule-set data can be downloaded again.

The backup checks local rule-set paths and TLS key/certificate path fields in the active plain-JSON configuration. Referenced files must exist under the service owner's `~/Library/Application Support/sbm/`; an external or missing referenced file causes backup to fail rather than silently producing an incomplete archive. Other types of external dependencies are not automatically discovered. Move required assets into the managed directory and update their paths before backing up. The core must be installed separately on the restore machine, and the restored configuration must be compatible with its version. Prefer relative asset references when moving backups between different user home directories.

`sbm config restore --file /path/to/backup.zip` validates archive members, file checksums and the configuration before completing. It restores the archived managed files and boot-startup setting, while retaining whether the core was running or stopped and preserving Direct or Office routing if one was selected. A running service is restarted once. Other existing files that are not in the archive are left in place. If validation or activation fails, sbm attempts to restore the prior files, boot setting and service state. Restore does not change the source file originally supplied to `sbm start --config`.

## Restore and rollback

Keep operational JSON, credentials, certificates, local assets, and any peer identities in your own private backup; they are absent from this repository. From a fresh clone, build/install the manager, install a compatible core, restore assets, then apply the backed-up JSON with `sbm start --config`. Enable boot startup separately if wanted. Reusing a device identity requires retiring its old active instance first.

For manual recovery, run `sbm install --version <known-good-version>` if necessary, and apply the previous config with `sbm start --config "$HOME/Library/Application Support/sbm/config.json.previous"`. Copy that backup elsewhere first if you need to retain it, since applying it updates the previous-config backup. Keep configuration and asset versions compatible. Automatic rollback covers failed replacements, not power loss during a command or network failures after successful startup.

## Validation

```sh
bun test
bun run typecheck
bun run build
env -i PATH=/usr/bin:/bin ./dist/sbm --help
```

All tests live under `test/` and run together with `bun test`. The suite builds the CLI automatically and includes source and compiled tests. The native test covers CLI/self invocation, subprocess errors and timeouts, exclusive binary writes and permissions, routes, locks, backup ownership, restore, and rollback. ScriptC compiles the programs in `test/fixtures/`, and the test runner executes them with Bun and Node.js absent from `PATH`.

App tests cover stopped/running updates, password-free exit changes including Office, validation before authorization, cancellation, stale switch clicks, and version comparisons. Downloader tests cover binary streams, byte progress, redirects, size mismatches, cancellation, and cleanup. Compiled tests verify a real chunked network response with incremental progress, an official HTTPS core download into a disposable cache without activation, and the app's native worker/FFI startup with no Node or Bun on `PATH`.

The launchd test runs as part of the same suite. Run tests as your logged-in macOS user with Xcode Command Line Tools installed and network access to GitHub. It downloads or reuses the verified official core, exercises the same lifecycle code in a disposable **user** launchd domain, and verifies actual SOCKS traffic to a loopback HTTP server before and after moving the core and configuration to a user Library path. It removes its job and files afterwards. Source and compiled tests also cover migration rollback, path collisions, ownership records, unprivileged status, stopped core updates, and cancellation before a running update. Privileged system-service activation, password-prompt cancellation, actual reboot persistence, and real TUN/private-network traffic still require separate runtime verification.

The routing fixture uses `SBM_TEST_CORE` (or the installed user core) in a disposable directory with loopback listeners. It verifies TCP by IP and hostname plus UDP DNS: normal rules reject/refuse, the configured internal `100.96.0.0/24` route stays available in direct mode, direct requests succeed, and selecting a VPS exit restores the original behavior without changing the core PID. It does not alter the active service or TUN routing.
