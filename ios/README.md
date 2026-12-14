# Mesh for Claude Code — iPhone app

A small native SwiftUI app that wraps the live mesh. You open the mesh served by the Mac app (the 📱 phone access),
or by the always-on server program (`server/mesh-server.js`), in a full-screen `WKWebView`. It adds what the plain
home-screen web page can't do: a QR-code pairing screen, several saved hosts with automatic fallback between them,
native alert/confirm/prompt dialogs and the keyboard height reported to the page.

The page itself (sessions, drawer, grid, live terminal, Live panel…) is the phone web app in `phone/`. See the
[main README](../README.md) for what it shows.

## Requirements

- macOS with Xcode (iOS 17 SDK or later) and [XcodeGen](https://github.com/yonaskolb/XcodeGen): `brew install xcodegen`
- An Apple ID signed in at **Xcode → Settings → Accounts** (a free one works; the app then expires after 7 days)
- An iPhone on iOS 17 or later, unlocked, connected by cable or on the same Wi-Fi
- The Mac app with phone access on, or the server program running (both listen on port **47320**)

## Build and install

```bash
brew install xcodegen
bash ios/install.sh
```

`install.sh` finds the first connected physical iPhone (`xcrun devicectl`), runs `xcodegen generate`, builds the
Release configuration into `ios/build/` with `-allowProvisioningUpdates`, and installs the app on the phone. With a
free Apple ID, run it again every 7 days.

To work on it in Xcode instead: `cd ios && xcodegen generate && open ClaudeMesh.xcodeproj` (scheme `ClaudeMesh`).
`ClaudeMesh.xcodeproj` is generated from `project.yml`. Change `project.yml`, not the project file.

## Configuration

Name, bundle id and signing team come from `Mesh.xcconfig`, which includes an optional, gitignored `Local.xcconfig`
next to it:

| Setting | Default | Used for |
|---|---|---|
| `MESH_NAME` | `Mesh for Claude Code` | Product name, home-screen name (`CFBundleDisplayName`) and every text in the app |
| `MESH_BUNDLE_ID` | `dev.meshforclaudecode.ios` | Bundle identifier |
| `DEVELOPMENT_TEAM` | (none) | Your signing team id |

Example `ios/Local.xcconfig`:

```
MESH_NAME = My Mesh
MESH_BUNDLE_ID = com.example.mymesh.ios
DEVELOPMENT_TEAM = ABCDE12345
```

Other build facts (from `project.yml`): iPhone only, deployment target iOS 17.0, portrait and landscape, always dark.
ProMotion phones can run above 60 Hz. App Transport Security allows plain `http`, because the Mac and the server
serve the page over http on your Wi-Fi or Tailscale address. Don't add `NSAllowsLocalNetworking`: with it, iOS ignores
`NSAllowsArbitraryLoads` and Tailscale addresses are blocked. The app asks for camera (QR scan, photos), microphone
(video), photo library (attachments) and local network access.

## Pairing

On first launch the app shows the pairing screen:

- **Mac:** open the Mac app, click 📱, turn on phone access, then tap **Scan QR code**. Use the Tailscale QR code to
  reach the Mac from anywhere.
- **Server:** run `node server/mesh-server.js --pair` on the server and paste the printed link into
  **…or paste the pairing link**, then tap **Connect**.

A pairing link must be `http(s)://<host>:47320/…?t=<key>`. Pasted text may contain extra characters: the app takes the
first http(s) link in it. Each host keeps its own key. A new link for a host that's already paired replaces the old one,
and other hosts are kept. Links are saved on the phone (`UserDefaults`). The page's own data (pairing key, saved
views) is kept per host in the web view's storage.

## Using it

- **Hosts and fallback.** The saved hosts are tried in order, e.g. the Mac over Tailscale, the Mac on Wi-Fi, then the
  server. If a host doesn't answer (12 s load timeout), the next one is tried. If the page reports that its host went
  silent, the app also moves on. While a fallback host is open, the app checks the hosts listed before it every 60 s
  and switches back to the first one that answers. If none answers, a **Can't reach your Mac** card offers **Retry**
  and **Hosts…**. The app retries by itself when it comes back to the foreground.
- **Connection menu.** Hold three fingers on the screen (about 0.6 s) or tap **Hosts…** to open the menu: **Reload**,
  **Connect to <host>** for each saved host, **Add a host (pairing link)** and **Forget all hosts**. Forgetting all
  hosts goes back to the pairing screen.
- **Links.** Links with other schemes (`vnc://` for the Screen Sharing buttons, `tel:`, `mailto:` …) open in the app
  that handles them. If no app handles `vnc://`, the app suggests installing RVNC Viewer.

## Files

```
project.yml                 XcodeGen spec (generates ClaudeMesh.xcodeproj)
Mesh.xcconfig               public name / bundle id; includes your gitignored Local.xcconfig
install.sh                  build + install on a connected iPhone
ClaudeMesh/ClaudeMeshApp.swift   app entry, saved pairing links (Pairing)
ClaudeMesh/PairingView.swift     pairing screen, QR scanner
ClaudeMesh/MeshScreen.swift      full-screen web view, host fallback, connection menu, native dialogs
```

## Notes for maintainers

- The page and the app talk through `window.webkit.messageHandlers.mesh`: the page sends `"offline"` when its host
  stops sending data, and the app calls `window.meshKeyboard(<px>)` with the keyboard height
  (`phone/phone.js`).
- CI (`.github/workflows/build.yml` at the repo root) doesn't build this app. Build it locally with `install.sh`.
