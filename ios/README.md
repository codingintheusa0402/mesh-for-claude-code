# iPhone app

A small native SwiftUI shell around the live mesh. The Mac app (📱 button) or the server program
(`server/mesh-server.js`) serves the mesh page on port 47320, and this app shows that page full screen in a
`WKWebView`. It adds a QR-code pairing screen, a native "can't reach" screen, and automatic switching between
several paired hosts.

The app is optional. The same page also works in Safari on the phone.

## What it does

- **Pairing.** Scan the QR code the Mac app shows after you click 📱 and turn on phone access, or paste a pairing
  link (from the Mac or from `node server/mesh-server.js --pair`). A link is accepted only if it is `http(s)`, uses
  port 47320 and has a non-empty `t=` key. When you paste text that has extra characters around the link, the app
  uses the first `http(s)://` link it finds.
- **Several hosts, one per address.** Links are saved in the order they are tried, for example the Mac over
  Tailscale, then the Mac on Wi-Fi, then the server. A new link for a host you already paired replaces that host's
  old link.
- **Automatic fallback.** If a host doesn't answer, the app tries the next one. If the page reports that its host
  went quiet (the page posts `offline` to the `mesh` message handler), the app also moves to the next host. While it
  is on a fallback host, it checks the earlier hosts every 60 seconds and goes back to the first one that answers
  again.
- **Can't-reach screen.** When no host answers, the app shows **Retry** and **Hosts…**. It retries by itself when
  the app comes back to the foreground.
- **Connection menu.** Long-press with three fingers anywhere to open it: **Reload**, **Connect to `<host>`** for
  each paired host, **Add a host (pairing link)** and **Forget all hosts**.
- **Keyboard height.** The app tells the page how much of the screen the keyboard covers
  (`window.meshKeyboard(h)`), so the typing area stays above it.
- **Native dialogs and links.** The page's alert, confirm and prompt dialogs show as native alerts. Links with a
  scheme other than http/https (for example `vnc://` from the Screen Sharing buttons, `tel:` or `mailto:`) open in
  the app that handles that scheme. For `vnc://`, the app asks you to install RVNC Viewer if no app can open it.
- Dark appearance, portrait and landscape, iPhone only, iOS 17 or later.

## Requirements

- macOS with Xcode, signed in with an Apple ID at **Xcode ▸ Settings ▸ Accounts** (a free Apple ID works).
- [XcodeGen](https://github.com/yonaskolb/XcodeGen): `brew install xcodegen`.
- An iPhone connected by cable (or on the same Wi-Fi) and unlocked.
- The mesh running somewhere the phone can reach: the Mac app with phone access on, or the server program. Away from
  home, turn on Tailscale on the iPhone.

## Setup

1. Optional: give the app your own name, bundle id and signing team. Create `ios/Local.xcconfig` (gitignored):

   ```
   MESH_NAME = My Mesh
   MESH_BUNDLE_ID = com.example.mymesh.ios
   DEVELOPMENT_TEAM = ABCDE12345
   ```

2. Build and install:

   ```bash
   bash ios/install.sh
   ```

   The script finds the first connected iPhone (`xcrun devicectl`), runs `xcodegen generate`, builds the Release
   configuration into `ios/build/` with `-allowProvisioningUpdates`, and installs the app with
   `xcrun devicectl device install app`.

3. With a free Apple ID the signature expires after 7 days. Run `bash ios/install.sh` again to renew it.

To work on the app in Xcode instead, run `xcodegen generate` in `ios/` and open `ClaudeMesh.xcodeproj`.

## Configuration

| Setting | Where | Default | Used for |
|---|---|---|---|
| `MESH_NAME` | `Mesh.xcconfig`, overridden by `Local.xcconfig` | `Mesh for Claude Code` | Product name and the home-screen name; also shown in the app's texts and menus |
| `MESH_BUNDLE_ID` | same | `dev.meshforclaudecode.ios` | Bundle identifier |
| `DEVELOPMENT_TEAM` | `Local.xcconfig` | (none) | Signing team for automatic signing |

`Mesh.xcconfig` includes `Local.xcconfig` if it exists. Other build settings are in `project.yml`.

The app uses plain `http` to reach the Mac or server on your Wi-Fi or tailnet, so `Info.plist` sets
`NSAllowsArbitraryLoads`. Don't add `NSAllowsLocalNetworking`: when it is present, iOS ignores
`NSAllowsArbitraryLoads` and Tailscale addresses are blocked.

The app asks for these permissions: camera (scan the pairing QR code and take photos to attach to a session),
microphone (record a video to attach), photo library (attach photos and videos) and local network (reach the Mac).

## Files

```
project.yml                 XcodeGen project (target ClaudeMesh, iOS 17, iPhone)
Mesh.xcconfig               Public name and bundle id; includes your Local.xcconfig
install.sh                  Build and install on a connected iPhone
ClaudeMesh/
  ClaudeMeshApp.swift       App entry; Pairing (saved host links in UserDefaults)
  PairingView.swift         Pairing screen and the camera QR scanner
  MeshScreen.swift          Full-screen web view, host fallback, three-finger menu, native dialogs
  Info.plist                App Transport Security setting
  Assets.xcassets           App icon and accent colour
```

See the main [README](../README.md) for the Mac app and phone access.
