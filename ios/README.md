# Native iPhone app

A small SwiftUI app that shows the live mesh from the Mac app (or from the always-on server program) full screen on
your iPhone. It is a native shell around the same phone page (`phone/`) served on port **47320**: the app adds a QR
pairing screen, remembers several hosts and switches between them on its own, and passes the keyboard height and
`vnc://` links through to iOS.

It is optional. The phone page also works as a home-screen web app in Safari; build this app if you want the native
pairing screen and the automatic host fallback.

## What it does
- **Pairing.** On first launch it shows the pairing screen: **Scan QR code** (camera) or paste a pairing link and tap
  **Connect**. A valid link is an `http(s)` link on port 47320 with a `t=` pairing key. Extra pasted text around the
  link (chat formatting, a trailing dot) is ignored.
- **Several hosts, tried in order.** It keeps one link per host (for example the Mac over Tailscale, the Mac on Wi-Fi,
  then the server). Pairing a host again replaces only that host's link. On launch it opens the first host that
  answers. When a load fails, or the page reports that its host has sent no data for 20 s, it moves on to the next
  host.
- **Back to the preferred host.** While it is on a fallback host, it checks every 60 s whether an earlier host in the
  list answers again, and moves back to the first one that does.
- **Can't reach anything.** Once every host has been tried, it shows "Can't reach your Mac" ("…or the server" when
  more than one host is paired) with **Retry** and **Hosts…**. Coming back to the app retries on its own.
- **Connection menu.** Long-press with **three fingers** anywhere (about 0.6 s) for: **Reload**, **Connect to `<host>`**
  for each paired host, **Add a host (pairing link)**, and **Forget all hosts**.
- **Keyboard.** The app tells the page how much of the screen the keyboard covers (`window.meshKeyboard`), so the
  typing area sits above it.
- **Other links.** `vnc://` (Screen Sharing buttons), `tel:`, `mailto:` and other non-web links open in the app that
  owns them. For `vnc://` with no viewer installed, it suggests RVNC Viewer from the App Store.
- **Page dialogs.** The page's alert, confirm and prompt dialogs show as native iOS alerts.
- Dark appearance, iPhone only, portrait and landscape, iOS 17 or later. On ProMotion iPhones it can run above 60 Hz.

## Requirements
- A Mac with Xcode, and [XcodeGen](https://github.com/yonaskolb/XcodeGen): `brew install xcodegen`.
- Xcode signed in with your Apple ID (**Xcode → Settings → Accounts**). A free Apple ID works. Its signing expires
  every 7 days, so re-run the install then.
- The iPhone connected by cable (or on the same Wi-Fi as a paired device) and unlocked.

## Setup
1. Optional: create `ios/Local.xcconfig` (gitignored) with your own name, bundle id and signing team. Without it the
   public defaults from `Mesh.xcconfig` are used:
   ```
   MESH_NAME = My Mesh
   MESH_BUNDLE_ID = com.example.mymesh.ios
   DEVELOPMENT_TEAM = ABCDE12345
   ```
2. Build and install it on the iPhone:
   ```
   bash ios/install.sh
   ```
   The script finds the first connected iPhone, runs `xcodegen generate`, builds the Release configuration into
   `ios/build/` (gitignored) and installs the app with `xcrun devicectl`.

To work on it in Xcode instead: `cd ios && xcodegen generate && open ClaudeMesh.xcodeproj`.

### Settings

| Setting | Where | Default | Used for |
|---|---|---|---|
| `MESH_NAME` | `Mesh.xcconfig` / `Local.xcconfig` | `Mesh for Claude Code` | App name on the home screen and in the app's texts |
| `MESH_BUNDLE_ID` | `Mesh.xcconfig` / `Local.xcconfig` | `dev.meshforclaudecode.ios` | Bundle identifier |
| `DEVELOPMENT_TEAM` | `Local.xcconfig` | none | Signing team |

Version, deployment target and the permission texts (camera, microphone, photo library, local network) are in
`project.yml`. Plain `http` is allowed (`NSAllowsArbitraryLoads`) because the Mac serves the page without TLS on your
Wi-Fi or Tailnet. Don't add `NSAllowsLocalNetworking`: when it is present, iOS ignores the other key and Tailscale
addresses are blocked.

## Usage
1. On the Mac, open the app, click **📱** and turn on phone access. It shows a QR code (and a Tailscale one, for using
   the app away from home).
2. In the iPhone app, tap **Scan QR code** and scan it, or paste the link.
3. To add the always-on server as a fallback, run `node server/mesh-server.js --pair` on it, then in the iPhone app
   long-press with three fingers → **Add a host (pairing link)** and paste the link it prints.
4. Away from home, turn on Tailscale on the iPhone.

The pairing link and the page's saved state are kept per host in the app's web data store; pairing links are in the
app's settings. **Forget all hosts** clears the links and returns to the pairing screen.

Note: the app only accepts links on port 47320. If you moved the phone server to another port with
`MESH_PHONE_PORT` (meant for isolated test runs), the app will refuse that link.

## Files
```
project.yml        XcodeGen project (target, Info.plist keys, permissions)
Mesh.xcconfig      Public app name and bundle id; includes your gitignored Local.xcconfig
install.sh         Build + install on a connected iPhone
ClaudeMesh/
  ClaudeMeshApp.swift  App entry; Pairing (saved hosts, link checks)
  PairingView.swift    Pairing screen and camera QR scanner
  MeshScreen.swift     Full-screen web view, host fallback, three-finger menu, native dialogs
  Assets.xcassets      App icon
```
`ClaudeMesh.xcodeproj` is generated from `project.yml`; regenerate it after changing `project.yml`.
