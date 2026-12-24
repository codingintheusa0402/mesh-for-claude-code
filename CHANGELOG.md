# Changelog

Newest first. Older changes are in the git log.

## 2026-12-25 — A fair exam for a refreshed session, and no script talks to the wrong window
- Session refresh: a question about a general rule that is not in the handoff expected "the handoff does not say", so right answers failed and the whole refresh was paid for nothing. Such questions now stand in the settings with their answer (`"ask"`). An expected fact holds only what its question asks for, and where a fact was read is not graded. An answer that the short key calls wrong is judged once more by the handoff itself and counts as right only with words that really stand there (6 of 16 real cases).
- Protected sessions: the new session's window is called "(new) <name>" until it is told to go on. A script's alert typed into it during the exam could be lost with it.
- Chat room on the Mac: half-typed words and messages that were not sent go on to the session's next room when a refresh replaced its terminal.
- A message goes in exactly once, also when the app is restarted or dies while it types it: message ids are kept on disk, and a message that was cut off is looked up in the session's own transcript before it is typed again (before: 15 of 90 went in twice).
- An error nobody caught no longer stops the whole app behind an error window until someone clicks it away; it is written to update.log.
- Phone: a photo that cannot be stored because the disk is full says so and leaves no empty file.
- Broadcast list: a long session name wraps instead of adding a sideways scrollbar.
- The sliding highlight of the header switches no longer animates for ever: it watched its own changes and asked for a new frame 60 times a second from the start on.
- The window rests when nobody can see it: hidden, covered, or nobody at the Mac for 10 minutes, it repaints every 10 seconds instead of every second (and at once when it is looked at again). Notices and sounds are not delayed. The animated profile pictures stand still too when nobody is at the Mac.
- Plan usage: when the request fails, the last real answer stays instead of an old number from the status line; with no answer at all the status line fills in.
- No banner for the session you are looking at. Uploaded files keep Korean and accented letters in their names.
- Phone: far less data. The page got the whole picture of all sessions (about 150 KB) every second, half a gigabyte an hour; it now gets it once and after that only what changed (about 4 KB). Text goes out packed, page files the phone already has are not sent again, opening the page no longer loads the list of all past sessions (1.5 MB), and a phone on a slow line gets the newest picture instead of a growing queue. The other Mac's regular question is packed too.
- Less clutter: the header shows "working" and "API errors" only when there is something to count, chat tiles in the grid have no empty icon row, and the phone's Display button stays away while its state is unknown.
- Phone: words that stand in the pane are not shown a second time in the session's sheet above it.
- QA: `node qa/refresh-exam.test.js`, `node qa/refresh-flow.test.js B0`, `node qa/refreshfix2.test.js`, `python3 qa/sc/qa-phone-kept.py`.

## 2026-12-25 — Words you typed stay with their session, also when it is refreshed
- Phone: when several quick messages were refused, only the last one came back. Now all do, one after the other, with their attachments. They and half-typed words survive the switch between Chat and Terminal, a look at another session, a reload of the page and a refresh of the session.
- Phone: when the open session was refreshed, the pane jumped to some other session. It now goes on with the one that took over. The Mac window's details panel does the same.
- A session whose terminal cannot be found is "not sent" with that reason, on the phone and in the Mac window. It counted as sent, and the words were gone.
- The other Mac's link breaks right after a message went in: the same words again go out under the same id and are not typed twice. A message that was refused may try again under its id (it got the old refusal for an hour). A phone page that iOS closed while it waited asks the Mac whether the message arrived (`/api/sent`).
- Details panel: words that could not be sent went into another session's box or were lost when you had switched. They come back at their own session.
- A Terminal.app that does not answer ends the send after 30 seconds, with the reason; it held up every later message of that session for ever. The phone gives up after 3 minutes.
- The size shown right after a `/compact` is an estimate and no longer starts the count of useless compacts again. The transcript reader notices a file that was written anew in the same place, and old lines written again do not hide newer ones.
- QA: `python3 qa/sc/qa-phone-kept.py`, `node qa/ctl-box.test.js`, `node qa/sc/qa-send-paths.js`, `node qa/transcript-read.test.js`, `node qa/refresh-size.test.js`.

## 2026-12-25 — Settings survive a kill and a bad edit; odd requests get a clear answer
- Settings files (pairing token, sessions to reopen, model fallback, colours, groups, view, team, windows) are written to a second file and renamed: a kill in the middle leaves the last good one. One that cannot be read (cut, empty, wrong type) is kept as `<file>.unreadable`; before, the next save wrote the defaults over it.
- A damaged `session-refresh.json` or `local/session-refresh.json` holds every refresh, with one alert. Before, it meant "nothing is excluded".
- A parked session that runs again (opened from History or by a start script) leaves the parked list. Its old entry could later open an old copy next to the real session.
- Phone server: long Korean and emoji text arrives whole (it broke at 64 KB borders), a request that is too big gets a clear "too big" instead of a cut connection, a `null` body is no longer an error 500, an upload without real content is refused, and a conversion without a session id starts nothing.
- QA: `node qa/settings-damage.test.js`, `node qa/atomic-settings.test.js`, `node qa/phone-body.test.js`, `node qa/refresh-size.test.js`.

## 2026-12-25 — Phone: your message arrives alone, in order, and is never lost
- The phone's message box typed raw keys into the session. With another sender at the same second both texts became one prompt, and with a question on the screen the Enter picked the highlighted answer. It now uses the same guarded send as the Mac's room. A number still answers an open question.
- Quick messages in a row arrive in the order you sent them (on the Mac too; six came out 1, 6, 2, 3, 4, 5). Yours never wait behind an automated one.
- A message that could not be sent comes back into the box of its own session, with its attachments, and the toast names the session and the reason. After a cut connection the same words go out under the same id, so they cannot arrive twice.
- The Enter that closes a Korean or Japanese syllable no longer sends the half-written message.
- A broadcast names the sessions it did not reach, and the box in the details panel keeps words that were not sent.
- The same words sent twice on purpose are two messages. A message over 12,000 characters says in the chat how much is not shown.
- QA: `python3 qa/sc/qa-phone-composer.py` (iPhone 15 in WebKit, the real phone server), `node qa/sc/qa-send-paths.js`, and with a running test copy `qa/qa-sandbox-sends.py`.

## 2026-12-25 — The context cap works for busy sessions, and a compact is not repeated for nothing
- What a fresh session starts at was noted three hours after its refresh. A session that worked meanwhile "started" at 255K instead of 96K, so Mesh said a refresh could not shrink it, sent a false alert, and left it far above its cap. In 15 days that cost about 316 M tokens. The size is now noted when the new session is handed over; wrong old values are dropped once.
- After a `/compact` the app showed the old size until the session's next reply, hours later at times. The compact fallback took it for a full session and compacted it again and again, down to nothing. The new size now shows at once.
- The compact fallback stops after three tries that change nothing, with one alert, and no longer acts because the process list did not answer once.
- A look at all sessions asks for the process list once instead of some 40 times. The settings file is written to a second file and renamed.
- QA: `node qa/refresh-size.test.js`.

## 2026-12-25 — Long transcripts are read in pieces
- To see when a session's `/loop` ticks next, and what a session wrote during a refresh, the app read its whole transcript, each time. With transcripts of up to 250 MB (19 sessions, 870 MB) one round cost about two seconds of standstill and over 1 GB of memory, and a transcript above 512 MB could not be read at all. New `transcript-read.js` reads in pieces of 4 MB, starts near the end when only the newest lines count, and remembers how far it has read: the same round takes under a millisecond and no extra memory, with the same answers.
- QA: `node qa/transcript-read.test.js [seed]`.

## 2026-12-25 — Protected sessions: a refresh never interrupts, stops or doubles them
- New setting `protect` in `mesh.local.json`, per session name, for a session that must never stop and never run twice. While it is busy, Mesh does not refresh, park or compact it and types nothing into it: not at night, not at the context cap, not for a request file, not with "Refresh now". Busy means: in a turn, at a question, a background shell, sub-agents, child jobs, recent activity, and by setting a lock file, a running process, an open task, reminders set inside it, or a check script of your own. What cannot be read counts as busy.
- The old session stays until the new one has proved itself: a fresh and complete handoff, correct answers about it, a last look at the signals, the go-ahead, and a first real turn that ends without an error. Before, the old one was closed right after the go-ahead. A question on the screen or a tool that hangs is no proof.
- When a refresh fails, the old session stays and the new one is closed, but never the last copy, never in the middle of a turn, and never while a job runs that it may have started. When it is not clear which copy is right, both stay, nothing more is tried, and one alert says so. There is also one alert when no copy is left, when the new one is the only one, when the old one stays open next to the new one, and when a closed new one had already used its tools.
- One look at the session list can miss a live session. It counts as ended only after 30 seconds without it and when its process is gone.
- A restart of the app in the middle of a refresh is settled by the same rules, after both sessions are back. The journal of a refresh can no longer be left half written, one that cannot be read is reported, and the session's `/loop` starts again in the new session once, after the old one is closed, never in both.
- A parked protected session comes back only after it answered the questions about its handoff. If the real one is back meanwhile, or the app restarts in between, no second copy stays.
- Settings that are wrong or cannot be read hold the refresh and are named in one alert. They never mean "nothing is protected".
- For every session: after three failed tries in a row the automatic ones stop, with the reasons in `REFRESH-STOPPED.md` next to the handoff and one alert. A terminal left in tmux scroll mode is taken out of it first. Two refreshes can no longer start at the same moment. "Refresh now" is no longer greyed out only because the check script was not asked in the last minute: it is asked when you press it.
- Sessions without `protect` are refreshed as before (`"proveFor": "all"` in `local/session-refresh.json` gives every session the new hand-over).
- QA (a fake world: no app, no tmux, no model): `node qa/refresh-flow.test.js`, `node qa/refreshfix.test.js`, `node qa/refreshfix2.test.js`, `node qa/rereview.test.js`, `node qa/qa-protect-alias.js`, and `node qa/rereview-prop.js [runs] [seed]`, which lets one to three things go wrong at random moments of a refresh and checks that the last copy is never closed, nothing is closed in the middle of a turn, and nothing ends in silence. See README, "Protected sessions".

## 2026-12-24 — Token report scripts
- New plain scripts `scripts/token_report.py`, `token_limits.py`, `token_waste.py` and `token_monitor.py`: token use by session, model and sub-agent, limit status, waste detectors, and an alert-once monitor. No model calls, nothing runs inside the app. Tests: `qa/tokens/`.

## 2026-12-24 — Messages reach a session exactly once, in the right session, unchanged
- Sending from the desktop room, the phone and automation now goes through the same checks under one lock per pane: a message is refused while a permission or pick-one question is open (before, its Enter could answer the question), two senders at the same moment no longer merge into one prompt, and a second tap or retry while the first send still runs gets the first send's answer.
- Text that starts with `-`, `!` or `#`, or that contains a tab, arrives as text. Copy mode is left before typing. A pane that dies, or that belongs to another session by now, is reported as failed instead of sent.
- A send to a session on the other machine waits up to 150 seconds for its answer, so a slow delivery is no longer shown as failed and sent twice.
- A report by session name goes to the newest generation; a missing target or a failed send is logged. A new name with a line break is used as one line.
- QA: `node qa/sc/qa-send-paths.js`, `node qa/sc/qa-phone-send.js` (a fake Claude input box on a private tmux socket).

## 2026-12-24 — The model fallback never leaves a session at "Switch model?"
- When a conversation is cached, Claude Code answers a typed `/model <id>` with the question "Switch model?" and waits for a person; the input box is gone and the session stands still. Mesh now answers the question of its own `/model`, for the outage fallback and the limit fallback, there and back: one Enter per check, three at most, and no second `/model` into a session before the last one is through. What it typed is written down before the first key, so a question that comes late, or while the app restarts, is answered too, and the default model for new sessions is put back in that case as well.
- Only exactly this question is answered, word for word, with "Yes" marked and the model family Mesh typed. Any other dialog, the same options under another text, "No" marked, or a `/model` you typed yourself gets no key.
- After three tries, or three checks with a screen Mesh does not answer, it stops with one alert that names the session and what to press. While two sessions are held like that, `/model` is typed into no other one, and sessions named in `limitFallback` come last, so a question worded differently one day cannot stop them all.
- `/model` is no longer typed into a session whose screen cannot be read. Terminals inside the app and Terminal.app tabs are read now (before, `/model` was typed there without looking).
- After an outage no session goes back to a model whose weekly limit is used up. A session that its own limit moved off Opus is not part of an Opus outage; one that its limit moved onto Opus is, and it returns to that very model.
- New `limitFallback.at` (50 to 100, default 100): the percentage at which a named session is moved. New `limitFallback.backBelow` (default 50): it goes back as soon as the limit is under this number, also before the reset time. No ping-pong: once back, it is moved again only when the limit reaches `at` anew, and a session you put back by hand is left there until the limit is used up.
- The outage check works again: it now waits for its values before it decides (before, it never saw an outage). A switch that still fails after three tries ends with one alert, not a new try every check. Entries left over from an old outage are closed without typing anything into a session, and `/model` is typed only into an empty input box.
- QA: `node qa/qa-fallback-question.js`, `node qa/qa-fallback-question-tmux.js` (its own tmux server), `node qa/qa-fallback-fix.js`, `node qa/qa-async-values.js`.

## 2026-12-24 — A renamed session keeps everything (aliases)
- Optional `aliases` in `mesh.local.json`: `{ "<name shown>": ["<older name>"] }`. Every name of an entry means the same session and it is shown under the first one, so a session that is renamed (`/rename`, a new `-n`) keeps its refresh mode, model, launch flags, working-hours and no-park patterns, handoff folder, lineage, limit fallback and picture. Without it a new name looked like a new session: default settings, a second handoff folder, a new lineage.
- One helper, `session-alias.js`, used where a session is looked up by name (snapshot, refresh settings, handoff and lineage folders, limit fallback, pictures, reports). A session in the snapshot carries `aka` (its other names) for scripts.
- `<data folder>/aliases.json` (same map) is read live and merged over the bundled setting: an alias can be added or dropped without a restart (`{ "<name shown>": [] }` drops one).
- With no alias set nothing changes. QA: `node qa/qa-session-alias.js`.

## 2026-12-24 — Usage-limit fallback for named sessions
- Optional `limitFallback` in `mesh.local.json`: a named session on `from` is moved to `to` (`/model <id>`, safe point only) when its own weekly model limit reaches 100%, and back after the reset. Never types anything else, does nothing while a dialog is on screen, skipped when "All models" is also at 100%. State in `model-fallback.json`, one log line each way. Outage fallback is unchanged.
- Team config only (no code change): more sessions use the limit fallback, and the compact fallback skips two more sessions.

## 2026-12-23 — Git file watchers no longer count as running jobs
- Claude Code starts `git fsmonitor--daemon` helpers that live as long as the session. They were counted as background tasks, so a refresh was skipped again and again ("N child job(s) still running"), and after a forced refresh the old session stayed open beside the new one. They are now treated as helpers, so the old session closes once its real jobs have finished.

## 2026-12-22 — Fixed session name per tmux window
- Optional `windowNames` in `mesh.local.json`: `{ "<tmux session>:<window>": "<session name>" }`. A session in a mapped window is always shown under that name, whatever title the conversation got. Use it for a session that a script starts and clears before each job: its title changed after every clear, so its refresh mode, model, working hours and launch flags stopped applying, and the nightly refresh treated each new title as another session.

## 2026-12-22 — Compact fallback for sessions that cannot be refreshed
- Optional `compactFallback` in `local/session-refresh.json` (`enabled`, `minGapMin` default 180, `skip` name regexes, `keep` text). A session over its context cap whose refresh is blocked by a background shell or task, child jobs, idle sub-agents, working hours or exclusion, and that has been idle 10 minutes with an empty input box, gets one `/compact <keep text>` (never over unsent text, never while it works). A session that can be refreshed is refreshed instead. Logged as `COMPACT <name>: …`. Off when absent.

## 2026-12-22 — Smaller cheat card at refresh
- Optional `globalRules` in `local/session-refresh.json`: the path of the rule file every session already loads. The cheat card then leaves those rules out, carries one line saying they apply, and lists only the session's own rules (at most 1800 characters instead of 2600). Without the setting nothing changes. The cached rules part is rebuilt when that file changes.
- Handoff template section 2: rules already filed in a rule file are named by path and id, not copied.

## 2026-12-22 — Crew: teammates on other models
- New `crew/crew.py`: ask Codex (gpt), Antigravity (gemini) or another Claude from a session; per-session resumed conversations, parallel `panel`, read-only by default, one writer per folder, `crewBlocked` folder guard, state in `~/.mesh/crew/<sid>/`. Includes `crew/SKILL.md` and tests. See README.
- Crew in the session views (read-only, `crew-view.js`): one chip per teammate (name, model, spinner while working, error state) under the room header on the Mac and in the phone room; their asks and replies as labelled cards in the chat, in time order, markdown through the safe renderer, long replies fold with "Show more"; typing `@` at the start of the message box offers gpt, gemini, claude, all (inserts text only). Reads `~/.mesh/crew/<sid>/state.json` and the tail of `log.jsonl`, stat-cached, no timer, nothing for sessions without a crew folder; sid is validated.

## 2026-12-22 — Launch hook for local add-ons
- An optional `local/session-rules.js` can add launch flags (for example `--append-system-prompt '…'`) to every session Mesh starts or refreshes. Missing or failing hook: the launch is unchanged.
- Phone add-on rows can pass an inline `svg` icon.

## 2026-12-22 — Usage view: tokens by model per session
- Each session row has a thin stacked bar by model family; the detail card has a Model / Tokens / Share / Calls table.
- Optional setting `usageFlagsFile` (mesh.local.json): a JSON file `{ at, sessions: [{ sid, top, flags: [{ kind, why, fix }] }] }`. Flagged sessions get a "Routing" chip, the flag text in the detail card, and a "Flagged" filter. No file, no chip.

## 2026-12-16 — Fix: `~` as a session's start folder
- The refresh setting `cwd` accepts a bare `~` for the home folder; before, it was ignored without a message.

## 2026-12-16 — Fix: failed session refresh retried every few minutes
- A refresh triggered by context size now waits the usual 30 minutes before trying again. Before, each growth of the context counted as a new reason, so a failing session was retried every 4–7 minutes and used tokens each time.

## 2026-12-16 — Add-ons can open a session
- `window.openSessionByName(name)` brings a session to the front, the same as clicking it in the list (for add-on pills and panels).

## 2026-12-14 — Fix: hiding the model usage chips
- "Hide Model usage chips" (right-click or Window ▸ Show) now works when the header has 2 or 3 rows; before, the multi-row layout kept them on screen.

## 2026-12-13 — Header: hide any pill, up to 3 rows
- Right-click (two-finger click) a header pill to hide it; it comes back from Window ▸ Show (or Show everything). Pills with their own right-click menu (memory, Screen Share) get the Hide row in that menu.
- Window ▸ Show has two more switches: App name and logo, and Extra usage (now separate from Session / Week).
- Drag the header's bottom edge down for up to 3 rows of pills (they wrap instead of scrolling sideways), up for one row; double-click the edge for one row. Remembered.

## 2026-12-13 — Refresh loads a cheat card, not the whole rulebook
- A refreshed session used to re-read every rulebook file in full (40-530 KB, about 10k-130k tokens per refresh). It now reads a short cheat card (`CHEATCARD.md` next to the handoff, about 1.5k tokens): hard rules, current state, rulebook file paths. It opens a rulebook file only when a task touches a rule that isn't on the card.
- The card's rules part is rebuilt automatically when a rulebook file changes; the state part is written from each handoff. No card (the small model failed) = the old full re-read.
- The verification asks about a hard rule from the card instead of the rulebook headings.

## 2026-12-13 — Hangar in the chat theme; Artifacts sign-in
- The chat theme's side rail has a Skills & Connectors button. It opens the hangar, which in the chat theme looks like a messenger settings window: the categories as a list on the left, the items as a 4-column grid of cards, the chosen item's card with its buttons underneath. Same items and actions as before.
- Artifacts panel: "Continue with Google" / "Continue with Apple" now open the sign-in as a small window inside the app (in the panel's own saved session) instead of in the browser, where it could never finish ("Google didn't open").

## 2026-12-11 — ⌘Z in the chat input
- Pasting text or picking an emoji in a chat room no longer wipes the input's undo history: ⌘Z steps back through typing, pastes and deletions, ⌘⇧Z goes forward again.
- ⌘Z now also works in detached chat windows (it went to the main window).

## 2026-12-11 — A garbled grading reply no longer fails a refresh
- Session refresh has a small model write and grade the check questions. Now and then its reply was not valid JSON and the refresh was dropped, though the session's answers were never judged. It is now asked once more; if that reply is broken too, the refresh still fails and the old session stays. The pass mark is unchanged.

## 2026-12-10 — A stuck process check can't freeze the app
- Session refresh listed running processes with `ps` and no time limit; one `ps` that never returned froze the whole app (window, phone page, refreshes). Every such call now has a limit and is killed when it passes it.
- If the process list doesn't answer, a session counts as busy: it is not refreshed, parked or closed (before, a failed check looked like "nothing is running"). It is tried again later, and the log says why.

## 2026-12-09 — No backwards updates; add-ons survive a UI update
- After a restart, an update note left from an earlier install could make the app swap in an older UI copy (it then missed later fixes and the add-ons). The app now ignores an update note written before it started.
- A change to this machine's `local/*.json` settings now restarts the app when installed (it used to reload only the window, so the main process kept the old settings, e.g. a session's launch flags).
- A change to this machine's add-ons alone now counts as an update too (the build id gets a short add-on suffix, e.g. `faea127+3f2a`), so it reaches the running app.
- A UI-only update (applied without a restart) now carries this machine's add-ons (`local/renderer/`) along, so their panels and rail buttons stay.

## 2026-12-09 — Refresh on request
- A session can ask for its own refresh: write `~/.mesh/refresh-requests/<session name>` with the reason on the first line. Session refresh picks it up at the first safe moment (never while the session works, runs sub-agents, background tasks or child jobs; retried every 30 minutes), logs it as `requested: <reason>`, and deletes the file after a successful refresh.

## 2026-12-09 — Add-ons load in order
- Add-on scripts in `local/renderer/` now always run in name order. They were injected as async scripts, so after some launches a panel ran before a file it depends on and quietly didn't load (its rail button and panel were missing until the next launch).

## 2026-12-09 — Add-on buttons on the rail
- A local add-on can put its own button on the chat theme's left rail: `window.meshRail.add({ id, title, svg, click })`. The buttons sit under the app's own (Chats, New session, Token usage, Code map, Artifacts), with hover tips.

## 2026-12-09 — Artifacts panel in the app, hover tips
- The rail's **Artifacts** button now opens an **Artifacts** dock panel inside Mesh (also in Window ▸ Panels) instead of the browser. It shows claude.ai's artifacts gallery; sign in to claude.ai in the panel once (its own saved sign-in). Bar: Back, Reload, All artifacts, the page address, Open in browser. claude.ai links stay in the panel, other links open in the browser. The page is loaded only while the panel is open, and dropped when you close it. In the compact window sizes (no dock) the button still opens the browser.
- Hover tips: resting the pointer on a rail icon or on a top-bar pill or button shows what it is in a small bubble after about a third of a second (beside the rail icons, under the top bar items), in the theme's light or dark colours. They replace the slow native tooltips, which also vanished whenever a pill redrew.

## 2026-12-08 — Vacation mode: who is away
- A switch's **Vacation mode** has a **Who** choice: **Me: someone else answers for me** (as before: hours, admin, interval, faster window) or **A coworker: mention me instead of them** (just the coworker's name and the dates).
- A coworker's vacation is saved as `"who": "coworker"` with `"away": { "name" }` and doesn't change the switch's schedule or interval; your own vacation settings (hours, admin, interval) stay in the file for next time. The tool sends to you whatever it would have sent to or mentioned that coworker.
- The header pill reads "<name> away" on those days (and "<name> away 12/10" before). A block without `who` is your own vacation, as before.

## 2026-12-08 — Artifacts button in the rail
- The chat theme's left icon rail has an **Artifacts** button (page icon, under Code map). It opens your claude.ai artifacts gallery (claude.ai/code/artifacts) in the default browser, where you are signed in, so every artifact any session published is one click away.

## 2026-12-08 — Plain URLs are links
- In the chat view (Mac and phone) and anywhere else Mesh shows markdown, a bare `https://…` URL in a session's reply is now a clickable link, not only `[text](url)`. A trailing `.` `,` `)` and similar stays outside the link, and a URL that is already a link is left alone. Links open in the default browser.

## 2026-12-07 — Terminals readable in the light theme
- In the chat theme's Light mode, terminals now use dark text and ANSI colours (GitHub Light) instead of the dark terminal theme's near-white text, which vanished on the white page.
- Colours a program sets itself (Claude Code's own truecolor whites and greys) are darkened to at least 4.5:1 contrast against white (`minimumContrastRatio`). Text on its own coloured band, like the prompt row, keeps its colours.
- Dark mode, Match System on a dark Mac and the default look are unchanged. Terminals repaint as soon as the theme switches.

## 2026-12-02 — Phone add-ons from local/phone
- Files in `local/phone/` (gitignored) load in the phone page after it starts. An add-on adds a row to the ☰ menu with `meshPhone.addRow({ icon, label, open })`, draws in a sheet (`meshPhone.sheet`) and reads its data through `meshPhone.local('<channel>')`. That call goes to `/api/local/<channel>`, which needs the pairing token and is answered by `phone: { '<channel>': fn }` from `local/main.js`. A file not found in `local/phone/` is looked up in `local/renderer/`, so one view can serve both the Mac and the phone.

## 2026-12-02 — Phone: cleaner chat room and header
- The chat room no longer shows the Esc / Tab / arrow key row; it stays in the Terminal view, where it is used.
- The full-screen button is gone where the Chat / Terminal switch is shown (Terminal does the same).
- The header pills (Display, switches) sit in a strip that slides sideways, so each keeps its whole name instead of "Displ…".

## 2026-12-02 — Add-on panels from local/renderer
- Files in `local/renderer/` (gitignored, `*.js` and `*.css`) now load after the app (`renderer/local-addons.js`), so a team can add its own dockable panels without touching the app. A panel registers with `meshDock` and gets its data from `local/main.js` through `window.api.local('<channel>')`. Nothing loads when the folder is absent.

## 2026-12-01 — Chat rooms look like the phone app
- Markdown tables in replies are drawn as tables (header, rows, column alignment), numbered lists as numbered lists, `---` as a rule.
- Files a session sends you (SendUserFile) show as its message: the caption as text, pictures as pictures, videos as cards with their first frame and a play button (a click plays it in the Mac's player).
- A video sent by a session on the other Mac plays here too: a click copies it over once (kept 3 days in the temp folder) and plays it; its card shows the first frame as well. The other Mac serves only videos that session sent (`/api/chat-file`, `/api/chat-poster`, pairing token required).
- A run of tool calls is one line saying what it did ("Ran 16 commands, messaged 2 other sessions, read 1 file ›"); a click opens the calls.
- A prompt sent while the session was busy now shows its attached pictures and files instead of their paths.
- Long replies fold at a paragraph break after about 2,400 characters (was 900), never inside a table.

## 2026-11-30 — Header pills in your order
- Press and drag a pill in the header (a switch group such as Vacation · Autopilot ON · ⏱, the working / idle counts, Week / Extra usage, the memory pills) to another place: the others slide aside, and the order is kept across redraws, restarts and updates. A pill that is new or never moved keeps its own place; a plain click still clicks.

## 2026-11-30 — Working hours hold for real
- `busyHours` entries take a list of schedules (fixed owner hours plus a job's own mode file; inside any counts), so turning the job's schedule off no longer lifts the hold.
- `"valve": false` switches the 90 % safety valve off for that entry: no refresh at all inside its hours.
- **Refresh now** inside a session's working hours runs only from the Mesh window (the owner's click). `/api/refresh` with `now` and no `owner: true` is refused and logged.

## 2026-11-30 — Privacy key (⌥M), and questions with descriptions in rooms
- **⌥M** takes every hidden chat off the screen: the Hidden row, their terminal tabs, their grid cells and any split they were in, and jumps to the app's own session's terminal. ⌥M again brings them back. Kept after a reload.
- **Questions with several answers** (Claude Code's AskUserQuestion: numbered options, each with a description under it, sometimes several questions in tabs) now show in the session's room as a choice card, with each option's description under its button. The descriptions used to end the list after the first option, so no card showed. "Type something." is not a button; the next question and the Submit step show as the next card.

## 2026-11-30 — Hide chats
- Right-click a chat (or type "/hide" in its command menu) → **Hide**: it moves into one folded **Hidden** row at the bottom of the chat list, with how many are inside, a typing indicator if one is working and a muted unread count. Click the row to open it; right-click a hidden chat → **Show** to bring it back. Hidden chats are remembered by name (so a chat stays hidden after its refresh starts a new session), are kept after restarts and updates, and don't count in the Unread chip.

## 2026-11-30 — A room's message replaces leftover text in the terminal
- Text left typed (not sent) in a session's terminal input box no longer blocks a message from its room. The room's message clears it first, then goes. Ctrl+U and Backspace from the bottom line up, never Esc or Ctrl+C, so a working session is not stopped. What was cleared is written to Mesh's log. Scripts and relays still wait for the box to be empty and never clear what you typed.

## 2026-11-30 — Sends that land, and no question from an old prompt
- **Enter when the message is in.** A send from a room pasted the message and pressed Enter 0.6 s later. A long message with pictures takes Claude Code longer than that, so the Enter was lost, the message stayed in the session's input box, and every Retry then failed with "its input box already has unsent text". Mesh now waits until the text sits in the box and stops changing, presses Enter, checks the box empties, and presses Enter again if it didn't (at most twice). If it still doesn't go, the room says so.
- **No question from an old prompt.** Past prompts higher up in the terminal start with "❯" too; with the input box empty below them, one read as a pick-one question. Whenever the input box is on screen there is no question.

## 2026-11-30 — Question card: no more false questions; picture thumbnails
- Newer Claude Code marks its input box with "❯" and a plain space, like a pick-one list, so a message of several lines waiting in the box showed in the room as a question with its lines as options (clicking them did nothing). The input box always sits right under a full-width rule and a list never does, so that tells them apart now.
- Picture paths in a question's text or options show as thumbnails with the file name, not as long paths (sessions on this Mac; the other Mac's files show by name).

## 2026-11-30 — Questions in the room, Retry, header tidy-up
- **The session's questions in its room.** When a session waits on a pick-one list in its terminal (a held message from another session, a permission question, a plan approval), its room shows it above the input box: the title, the text (folded when long, "Show all") and one button per option. A click moves the terminal's highlight there and presses Enter, also for a session on the other Mac. These lists mark their highlighted option with the same "❯" as the input box, so Mesh used to take the option for typed text and refuse every send ("its input box already has unsent text"); now a send while a list is up says the session is waiting for your choice.
- **Retry.** A message that didn't go stays in the room with "Not sent" and a **Retry** button (it used to vanish after 30 s), keeping its text and files.
- **Calendar.** The header shows only the next event; "+n" opens a list of the rest of today (time, how soon, all-day ones), each opening its event or joining its call, plus Open Google Calendar.
- **Switch pills as one group.** A switch's vacation pill, ON/OFF button and countdown sit in one capsule. A right-click on any of them opens its menu, which now ends with "Show in the header": tick off a pill to hide it. Hidden pills are saved with the rest of View ▸ Show (ui.json), so they stay hidden after updates and restarts; bring them back from the same menu or View ▸ Show.
- **Segmented switches with motion.** Mesh / Split / Grid (and every segmented switch in the header) folds to the chosen option and opens smoothly on hover. A highlight slides to the option you click, and follows the pointer when you hold and drag across, choosing the nearest option when you let go. Off in Simple mode and with Reduce Motion.

## 2026-11-30 — Automatic prompts look automatic; helper sessions hang under their parent
- **Automatic prompts.** Prompts typed into a session by automation (your scripts' wake-ups and relays, Mesh's session refresh, model fallback, card questions and reports) no longer look like your messages. Claude Code records every typed prompt as human, so Mesh keeps a small log (`~/.config/mesh/auto_prompts.jsonl`: time, sender, a hash of the text, never the text). Every automatic send from Mesh writes it, and so does the shared `pane_inject.py` helper that the scripts use. A room shows a prompt found there as a quiet dashed notice in the middle, labelled "Auto · <sender>", and folds a long one to two lines (click to open). Older prompts are recognised by wake-line prefixes listed in `~/.config/mesh/auto_prefixes.json`. What you send from a room, the phone or the other Mac stays your bubble.
- **Helper sessions.** In the chat list, a session another session started now hangs under it on a thread line, smaller and greyed, and the parent shows "▾ n" to fold them. Headless helpers that a scheduled job started (no session parent, e.g. the weekly docs run) share one "Background helpers" row, folded unless you open it. The parent sorts by its newest helper, and a filter that matches only a helper still shows it under its parent.

## 2026-11-30 — Rooms show prompts sent while the session was busy
- A prompt typed (or injected, like Autopilot's wake-ups) while the session was working is saved in the transcript as a queued command, not as a user message, so the room left it out although the terminal showed it. These now appear as your messages where the terminal shows them. Background-task notices and messages relayed from other sessions are still left out.

## 2026-11-30 — Autopilot menu readable in the chat theme
- The menu under a switch pill (Autopilot ON: check interval, schedule, vacation mode) kept its fixed near-black background while the light chat theme gave its labels dark text, so most of it could not be read. It now uses the theme's pop-up colours (white with dark text, or dark grey with light text in dark mode), including its fields.

## 2026-11-28 — Rooms showed an old copy of the conversation
- A session's transcript can exist in two project folders under the same session id (it was resumed from another folder, or a move left an old copy). Mesh took the first one it found, so a room could show the conversation as it was weeks ago and skip everything since. It now takes the one written last. This also fixes the session refresh, which could copy the old transcript into its handoff. The folder scan is cached for 5 s per session.

## 2026-11-28 — Animated pictures never restart: frame sheets on one clock
- Swapping picture elements back after a rebuild was not enough: the chat list is rebuilt whenever a status or the Unread / Working counts change, and the pictures still started over. Small animated pictures (lists, rooms, tabs, board) now come from a frame sheet instead of a GIF: the picture's forward-then-backward loop at 128 px as one JPEG of 8 x 8 frames, and one 10 fps timer picks the frame from the clock. A rebuilt row shows the right frame at once, all windows show the same frame, and each picture has its own offset so they are not in step. The timer pauses while the window is hidden and only moves pictures that are on screen (scrolled-away messages and hidden panels stay still), so it adds little CPU.
- Better colour too: a JPEG sheet keeps all colours, where a GIF has 256 (382 KB for a 58-frame sheet against 650 KB for the 128 px GIF).
- The GIF copies stay for the picker, the orbit pop-up and the profile card. The element-swapping code is gone.

## 2026-11-28 — Profile card, lighter pictures, pictures out of step
- **Profile card.** A click on a session's picture (chat list, room header, a message in a room, Simple-board card, detached windows) opens its profile, like a messenger's: the picture large, name, status and machine, then project, model, context used, today's tokens and cost, total cost and turns, how long it has run (and its generation), subagents. **Chat** opens its room, **Change picture** (or a click on the big picture) opens the picture picker. Esc or a click outside closes it.
- **Pictures at the size they are shown.** A new 128 px copy is used everywhere a picture is small (lists, rooms, tabs, Live panel; at most 64 px on screen, so still sharp on a Retina screen). 256 px is left for the picker and the orbit pop-up, 512 px for the profile card. A 128 px GIF is about a quarter of the 256 px one, so the window holds much less image data.
- **Out of step.** Each animated picture starts at its own point of its loop (from its file name), so pictures that start together no longer turn around at the same moment, which looked like all of them restarting at once.

## 2026-11-27 — Popped-out windows get updates without a restart too
- An update that applies without a restart reloaded only the main window; a popped-out Sessions list or room kept loading the installed version's code, even when reopened, so fixes (like GIF pictures that keep playing through refreshes) did not reach them. New pop-outs now load the same updated code as the main window.

## 2026-11-27 — Animated pictures no longer restart when a list refreshes
- The chat list, board, rooms and the picture picker are rebuilt on every status change, and Chromium starts each new picture at its first frame, so GIFs kept restarting. When a rebuild drops an animated picture and adds the same one back, the old picture element is now put back in place of the new one (before the next paint), so it keeps playing. A first try that kept a hidden copy of each GIF did not help in the app and is gone.

## 2026-11-27 — Animated session pictures loop back and forth
- A GIF picture now plays forward and then backward (0…N-1, then N-2…1) before it starts again, so the loop has no jump back to the first frame and a 3 s GIF moves smoothly for about 6 s. The cached copies are made again once, by themselves (about 2 s per picture, one at a time).

## 2026-11-27 — Detached rooms: the header picture opens the picker again
- In a room in its own window, clicking the session's picture (or letter) in the header did nothing: the header is the window's drag area and took the click. The picture is now outside the drag area, so a click opens the picture picker as in the main window.

## 2026-11-27 — Two texts showed a raw placeholder
- The Details panel's note for a session in this app read "Runs inside ${APP_NAME}", and the "versions differ" tooltip showed "\" + APP_NAME + \""; both now show the app's name.

## 2026-11-27 — README: chat theme screenshots and GIF
- New **Chat theme** part of the Tour: light and dark side by side, a GIF of a prompt sent in a room (pending bubble, "…", tool calls, reply), a room in its own window and the iPhone room. Linked from the feature list and the top links. Made with demo sessions only (a throwaway instance with made-up projects and generated pictures).
- New files in docs/media: chat-light.png, chat-dark.png, chat-room.gif, chat-popout.png, phone-chat.png.

## 2026-11-27 — Terminals panel: up to 4 terminals at once
- Split view in the Terminals panel: the new split button after ＋ in the tab row (or ⌘\\) shows the current terminal and the last other one side by side; ⌘-click a tab, or drag a tab down onto the terminal area (it outlines), to add one, up to 4; ⌘-click a shown tab or × on its pane label to take it out. Two sit side by side (stacked in a tall panel), three as three columns or one tall pane plus two, four as 2 × 2. Clicking a pane focuses it (outlined, its tab lit); clicking a tab that isn't shown puts it into the focused pane. Tabs on screen are underlined. Works in both themes (each chat room fills its pane); not in Grid view or the mini window. Which terminals are split is kept per machine, so it comes back after a restart.

## 2026-11-27 — Chat room: older messages no longer vanish after pasted pictures
- The chat room read only the last 2 MB of a session's transcript. Pasted screenshots and pictures a session opens are kept there as base64 lines of 0.5 MB and more, so a few of them filled that window and the room showed only the latest tool calls, with your messages above gone. It now reads further back (2, 8, then 32 MB) until it has the messages it needs, and after that parses only what was added since the last read. Same for the iPhone room and detached windows.

## 2026-11-27 — Session refresh: working hours per session
- `busyHours` in `local/session-refresh.json` (`match`, `schedule` = a schedule object or a JSON file whose `schedule` key is read live: enabled, start, end, days Mon=0..Sun=6, tz; optional `note` command). Inside a session's working hours no automatic refresh, handoff or idle park runs for it: a due context-cap or nightly refresh waits and runs on the first check after the hours end (log line HOLD). A refresh you start yourself still runs any time. Safety valve: at 90 % or more of the model's context window it refreshes anyway, logs VALVE and runs `note` with the reason.

## 2026-11-27 — iPhone page: the session panel is a chat room in the chat theme
- With the chat theme on (Light / Dark / Match System), the open session's panel shows the session as a chat room, like the desktop app: your prompts on the right in yellow bubbles, replies on the left with the session's picture and name (markdown rendered, long ones folded with See more), tool calls as small grey lines (a long run folded to "+ N more tool calls"), times, day dividers, pictures (tap for full size) and a "…" bubble while the session works. It reads the session's transcript (/api/chat, forwarded for a session on the other Mac) every 2 s while it works and every 6 s when idle, never while the page is hidden or on Grid; only changed rows are redrawn and it follows the newest message unless you scrolled up (↓ jumps back). New file phone/phone-room.js.
- A **Chat / Terminal** switch in the session header goes back to the live terminal (Chat / Status for a session without a terminal here); the choice is kept on the phone. The Default theme shows the terminal as before. The key row and the input bar keep working in the room; a sent message shows as a pending bubble (read mark "1") until the transcript has it, matched ignoring spacing, file paths and [Image #n].
- Text in the room can be long-pressed for Select / Select All / Copy (also the terminal's text rows); buttons and keys stay unselectable.
- Attaching with + no longer puts the uploaded file's path into the text box: attachments wait as chips above the input (a picture as its thumbnail, × removes it) and their paths are added only when sent; the pending bubble shows the picture. Same for the session sheet and the status panel.
- Narrow phones: the Display and switch buttons in the header show the label over the state (each cut with …, never mid-word, the last-run time hidden), so the title keeps its 90 px and nothing runs off an iPhone 15's screen. The session header's picture shows its initial again (a rule hiding the name also hid it).

## 2026-11-27 — The session that runs the app is tagged Core
- The tag on the session that runs this app (the star in the middle of the mesh) reads Core instead of sun, in the window and on the iPhone page.

## 2026-11-27 — Code map, all projects: a Detail view
- **Simple / Detail** in the all-projects header. **Detail** draws every project's real items and links instead of one hub and its biggest areas: small dots coloured by area (a pastel palette per project), hair-thin curved links, each project a dense cluster around its hub (picture and name, small), loose areas floating as islands, and the links between projects (folder, imports, same names, messages, lineage) drawn faintly between the clusters. Big projects are sampled: half their best-linked items and half spread over their areas, at most 1,500 per project and about 9,000 items / 15,000 links in all (both Macs share the budget), so the header says "showing N of M items". Hover an item for its name, file, area and project; click it to light up its neighbours; double-click a cluster to open that project's own map. Search dims everything that doesn't match. The layout runs once in a Web Worker and then stays still; drawing is batched per colour and only what is in view, so panning stays well under a frame (about 1 ms per redraw with 8,300 items). Its data is a separate call (the Simple view stays light), cached per graph.json; the other Mac's half comes from GET /api/codemap-hub?detail=1. The choice is remembered; light and dark themes both have their own look.
- Simple view: labels no longer overlap. A session's name under its picture and the project's name under the hub (two sessions on one folder, say) now go below, above or beside their dot, wherever there is room; area names that fit nowhere are left out until you zoom in.

## 2026-11-27 — At most 6 detached chat windows
- Each detached window is its own page process (about 90 MB, ~0% CPU when idle). At most 6 stay open (MESH_CHATWIN_MAX); opening another docks the one used longest ago back into the main window.

## 2026-11-27 — Code map, all projects: both Macs
- The all-projects map showed only the sessions of the Mac it was opened on. Each Mac now serves its half (GET /api/codemap-hub, its own sessions and maps) and the window merges the other Mac's in: its projects with their areas, a folder both Macs work in as one hub, and folder-inside links across the two Macs.

## 2026-11-27 — A session tab tears off when dragged out of the Terminals panel
- Chat theme: a session tab dragged outside the Terminals panel (onto the session board, the sidebar, anywhere else in the window) now opens its room in a window of its own when let go; before, only dragging it outside the whole window did. Inside the panel a drag still just reorders the tabs.

## 2026-11-27 — Detached chat windows load their own data and report errors
- A room dragged out of the window could open blank. The window now asks for the snapshot itself once it has loaded (and again 1.5 s later) instead of relying only on the push, shows any error in the window, and logs errors, hangs and crashes to chatwin.log in the app's data folder; a crashed page reloads.

## 2026-11-27 — Code map: all projects in one picture
- **Code map** is now a view of its own: the new graph icon in the chat theme's left rail, or **View ▸ Code Map (All Projects)** (⌘⇧M) in any theme. Its home page, **All projects**, draws every session's project as a hub (its picture or initial and name) with its code areas (Graphify communities, sized by how many items they hold) hanging off it. Hubs are linked where they really connect: a project folder inside another (with how many files the outer map shares), one project importing a module that is another's file, the same distinct code file names, messages between their sessions in the last 24 h, and sessions of the same handed-off lineage. Several sessions on one folder share its hub. Hover a link for what it is; click a hub for its details; double-click it, or click a session in the side list, to open that session's own map in the same window with **‹ All projects** to come back. Only maps that already exist are read (never a build); a project without one is a grey dashed hub with **Build map**. It follows Mesh's theme (light / dark) and sets the per-project map's own Light / Dark to match. Summaries are cached per graph.json, so twenty projects with thousands of items each stay smooth.

## 2026-11-27 — A sent message no longer shows twice in a chat room
- The "sending" bubble stays until the session's transcript has the message, matched by exact text. The terminal sometimes changes spacing (a double space came back single) or adds the attached files' paths, so the match failed and the message showed twice for a minute. The match now ignores spacing, file paths and [Image #n] tags.

## 2026-11-27 — Dragging a divider no longer lags
- Dragging the divider between panels (the Terminals panel, the sidebar or the dock split) refitted every terminal on every mouse move: each pixel reflowed the whole scrollback and resized the tmux pane, so Claude Code redrew non-stop. Terminals now keep their size while you drag and refit once when you let go; the panel size follows the pointer at most once per frame.

## 2026-11-27

- **iPhone page: the chat theme, light and dark, and profile pictures everywhere.** The phone page can now wear the desktop chat theme's look (the same palette as renderer/chat-theme.css): Light has a white list and Grid, the blue-grey room behind a session, white key and input pills and a yellow send button; Dark has #1E1E1E lists, a #1C1C1C room, grey pills and the same yellow. The terminal stays a dark rounded card in both, and Live keeps its dark view. **Theme** in the ☰ drawer cycles Default (the previous look) / Light / Dark / Match System; the choice is kept on the phone, and new phones start on Match System. Session pictures are now rounded squares (about 38 % corners) wherever a session shows: 44 px in the drawer (which no longer shows the `<>` icon) and the Sessions list, 40 px on Grid cards, 32 px in the session header (it was 22 px). Sessions without a picture show their initial on the session's colour, like the desktop, and GIFs stay animated. Drawer rows now show the session's last line under its name, like a chat list. The theme's label follows `chatThemeName` in mesh.local.json.

## 2026-11-26

- **Orbit view: a session's picture pops up over its bubble.** Rest the pointer on a bubble (about 0.6 s without moving) and the session's picture (GIFs animated, else its initial) pops up above it with its name, follows the bubble, and fades out when the pointer moves off, leaves the view or clicks. Resting on the mother star shows the sun session's picture. Pure DOM (renderer/orbit-avatar.js); nothing runs while the pointer is outside the orbit view.
- **Session pictures.** Click a session's avatar (a Simple-board card, a chat-list row or a room header, detached rooms too) to pick any picture or GIF from the pictures folder (`avatars` in mesh.local.json). Each is cropped to a centred square at 256 and 512 px (a wide GIF loses its sides and corner marks) and GIFs stay animated. The pick belongs to the session's NAME, so handoffs, refreshes and new generations keep it; it merges between the two Macs by name (last write wins) and shows on the other Mac within seconds. Pictures show on the board cards, chat list, Terminals tabs, room headers, the Live panel header and the iPhone page; sessions without one keep the initial letter. The picker has **Letter**, **Sync now** (runs the folder's sync command), **Show folder** and **Open in Drive**.
- **Sends clear the paste-bug leftovers by themselves.** A session's input box that holds only what the old room-paste bug left there ("[Image #13]" tokens, "Image pasted as …png", paths in Mesh's paste folder) is cleared with Ctrl+U before the send, so the send goes through. A box with anything a person typed is still never touched.
- **A send from the other Mac says at once when the session's input box isn't empty.** Mesh never types into a half-typed message; for a person's send from the other Mac it used to wait up to 2 minutes and the room showed only "Not sent: timeout". It now fails at once with "its input box already has unsent text (open its terminal view and clear it)". Relays and scripts still wait up to 2 minutes as before.
- **Fix: a restart during an install rolled the update back.** The restart helper waited for the exact version it expected; when the MacBook's auto-update installed a newer one during a manual restart, the newer one came up, did not match, and was replaced by the previous copy (the Mac stayed on the old version however often you restarted). The helper now counts any version that starts as up and rolls back only when nothing starts.
- **Chat theme: light and dark, the whole window, and rooms in windows of their own.** **View ▸ Theme** (and the star menu) now offers Default, the chat theme Light, Dark and Match System (follows macOS); every window follows a change. The theme now covers the whole main window: the header (grey pills, the Mesh / Split / Grid switch as pill filters, a yellow **+ New**), the dock's panel tabs, the Terminals tabs (one pill per session with avatar and unread badge), the Simple board (cards with avatar, bold name, grey details, unread badge), Details, menus and toasts; the Sessions panel gets the messenger's left icon rail. Dark follows the messenger's macOS dark mode (#1E1E1E list, #2A2A2A rail, #1C1C1C room, dark-grey replies, yellow own bubbles and read counts). Unread badges are red-orange (#FF5A36). A room or the chat list can be taken out into a window of its own: drag its tab out of the window, double-click a session in the list, or the pop-out button; several rooms can be open at once. Closing the window (or its dock-back button) puts it back; each window keeps its size and place per session (`chat-windows.json`). Detached windows use the same chat code (transcript, send, attach, paste, the other Mac) and get snapshots only while visible, so nothing polls more than a docked room did. Your sent message shows a yellow **1** until the session has it. Selected text in rooms is now clearly visible (blue, white on blue in your yellow bubbles); before, the selection was almost invisible on the light theme. The Default theme is unchanged.
- **Fix: ⌘V in a chat room went into the terminal underneath.** The terminal's own paste catcher took ⌘V first, so pasted pictures and files never showed as chips; they were typed into the session's hidden input box instead, and that leftover text then held every later send ("Not sent: timeout"). A paste in the room's input box is now the room's own: Finder-copied files and screenshots become chips (a copied file no longer pastes as its name), text pastes as text. Attachments sent to a session on the other Mac are uploaded there first, and a send to the other Mac waits up to 2 minutes (its half-typed-box guard) instead of timing out after 6 s.
- **Chat theme: a messenger look, with pictures and files.** The chat theme is now a light messenger look and can be picked in **View ▸ Theme** (Default / the theme's `chatThemeName`), kept in sync with the mother star's menu. Rooms have a blue-grey background, yellow bubbles for your prompts and white ones with avatar and name for replies, a tail on the first bubble of a run, the time (오후 3:12) beside the last bubble of each minute and date pills; the chat list is white with rounded-square avatars, bold names, grey previews, times and red unread badges. Pictures in a prompt (pasted screenshots kept in the transcript, or a picture file you attached) show as pictures: no bubble, rounded corners, up to 240 px wide with their shape kept, several as a 2-column grid; click opens a full-size viewer (← →, Esc closes). File paths at the start or end of a prompt show as file cards with a type icon, the name and the size ("파일 없음" when missing). Pictures are scaled down in main (480 px thumbnails, about 220 KB at most; 2400 px in the viewer) and only for keys the session's own transcript names; a session on the other Mac goes through its new `/api/chat-media`. The input bar shows attachments (+, drop, paste) as chips you can remove before sending, and its **전송** button turns yellow when there is something to send. Tool calls stay one grey line each, nothing polls more than before, and the default theme is unchanged.

## 2026-11-25

- **Live panel, rebuilt (Mac and iPhone share one view).** One **Live** entry in the Window menu (a submenu with pinned panels, every panel titled with its session). A header with session, status, model, a context bar against the refresh cap, the current tool or step, time since last activity and the session's Chrome. The Browser view gets a Chrome status strip (up / frozen / down, last health check, restarts today, tabs per owner, sign-ins), red warnings for a wrong port or account or a tab on the wrong Chrome, a tab picker grouped by port then owner, and a picture that fills the panel: one screenshot every 3 s at most while on screen (the old screencast is gone), blurred by default on mail, chat and pages with passwords or keys, never stored. Code shows the real command instead of Claude Code's shell wrapper, paths as `~` / `$SCRATCH`, and each process's run time and CPU. Calls are one line each (tap to expand), errors red, an errors-only filter, repeated errors folded with a count. The iPhone page opens the same view from **◉ Live** in a session's sheet. New `liveChrome` settings in mesh.local.json.
- **Fix: nightly session refresh ran all day.** Since the per-session nightly time (`timeFor`) was added, the line that sets the refresh time had ended up inside a code comment, so every session counted as due for its nightly refresh at any hour. Rounds ran about every 30 minutes and refreshed sessions that had just been refreshed. Refreshes again run only from each session's own time (default 04:00) until 07:00, once per night.

## 2026-11-22

- **Top-bar switches with a last-success time.** New mode-switch options: `"place": "top"` shows the switch as a button next to the screen-share button (and in the phone's top row) instead of a pill in the switch row; `"defaultOn": true` makes a missing file count as ON (only `"enabled": false` is OFF); `"lastFile"` (a JSON `{ "at" }`) adds the tool's last success, e.g. "Autologin ON · 23:03"; `"confirm": "off"` asks only before turning it off (`"none"` never asks).
- **Server display control.** With `"display": { "host": "<the always-on Mac>", "label": "Mini display" }` in mesh.local.json, the other Mac's screen-share button in the top bar shows that Mac's display state as a dot (green on, hollow off, amber when OFF isn't allowed), read live (CoreGraphics) every 15 s. Right-click the button (on the phone: the Display ON/OFF button in the top row) to turn the display OFF (`pmset displaysleepnow`, only the display sleeps) or ON (`caffeinate -u -t 2`). OFF is refused while system sleep is enabled or the Mac would lock after its display turns off, and the menu says why; Mesh never changes those settings. OFF writes `~/.mesh/display-off` so keep-awake helpers can skip their nudges until ON removes it. Every ON/OFF request is logged with where it came from in `display.log` next to the flag. Note: a Screen Sharing session to that Mac turns its display on (macOS does this).
- **Vacation mode for a mode switch.** A switch configured with `"vacation": true` gets a Vacation mode block in its right-click menu: start and end dates, daily hours, the admin who answers instead of you, how often the tool runs (default 3 min) and an optional faster window (default 1 min, 09:00–10:00). Saving checks the values, keeps the admin's ids that the tool filled in, and runs the tool once right away. While it's active a "Vacation · 3m" tag shows next to the pill, the countdown uses the vacation interval, and the pill doesn't say "Paused" outside the normal schedule.
- **No refresh loop when a session's rulebook alone fills its context.** Session refresh now remembers how big each refreshed session starts. When a session passes its context cap but is still within half a cap of that start, another refresh can't bring it down (the new session would read the same files and land in the same place), so it alerts once a day to trim the handoff's rulebook list or raise that session's cap, instead of refreshing every few hours. A session that started at 296K hit the 300K cap again three hours after its refresh.

## 2026-11-21

- **The idle pause now really stops the green "working" glow.** The pulse is synced from script, which stopped the CSS pause from reaching it, so the window kept recalculating styles about 145 times a second while nobody was there. Now the pulse pauses too, and the renderer does about 98% less work while paused. A page reloaded while nobody is there (a hot update, crash recovery) now starts paused too; before, it ran at full work until the next touch.
- **No more typing into a sub-agent by mistake.** While you look at one of a session's sub-agents, Claude Code's input box says "Message @<agent>…" and anything typed goes to that agent. Session refresh now skips such a session ("its input box is on sub-agent @…") instead of sending its handoff request there and waiting 30 minutes for an answer that never comes, and sends from the phone, relays and scripts are refused with the same reason instead of reaching the wrong conversation.
- **Rests when nobody is at the Mac.** After 10 minutes with no keyboard or mouse input (and no Screen Sharing viewer), the window is treated like a hidden one: the mesh stops drawing, terminals take their output in 10-second batches and CSS animations pause. The first touch brings everything back within about 2 seconds. A MacBook left on with the display awake for 5 hours had been using about 19% CPU this way. `MESH_IDLE_AWAY=<seconds>` changes the wait.

## 2026-11-20
- **Process diagnostics.** `GET /api/procs` (pairing token required) lists the app's processes from Electron (`pid`, type, name, start time, CPU, memory) and every open web page or view with the process it runs in, so a pile-up of renderer helpers can be traced to the window that made it without restarting the app with a debug port.
- **Terminal tabs show the session name.** The tag next to a tab said "Mac mini · command session" and squeezed the name to its first word and "…". It now says only the Mac (plus Hermes / script / helper when it isn't a normal session; the full text is in the tooltip), the name keeps at least 9 characters and the tag gives way first, and tabs may be 300 px wide (was 260).
- **Version 1.2.1: lighter while open.** The iPhone page no longer loads the mesh engine it stopped drawing on 11-15 (13 scripts and the three.js 3-D models): it now loads 7 scripts instead of 21, through a small stand-in (`phone/phone-viz.js`). On the Mac: the idle screen saver is off unless you tick it in View ▸ Mesh (its once-a-second idle poll stops too); the Live panel stops polling its job and its Chrome screencast while the panel is closed or the window is hidden; the All sessions list reloads every 60 s and not while hidden (was 20 s); countdowns skip hidden windows; the folder-stall check runs every 60 s (a slow call still flags a folder at once) and the memory popover's process list every 2 min.
- **Folder mirror stays small.** The iCloud viewing copy (`folderMirror`) now skips media work products (frames, upscales, renders, masters, video and audio, caches), caps files at 10 MB and each folder at 1 GB after filters (bigger folders aren't mirrored), and mirrors exactly with `--delete`, so pruned or skipped files leave iCloud too. Edits made in the copy are lost on the next pass. Before this, one project's upscale frames filled 12 GB of iCloud Drive and stayed there after the originals were pruned.
- **Sessions that run a skill get its folder.** A session started in the home folder that works through a hidden link (`~/.claude/skills/<name>` → the real skills folder) had no project folder, so no folder button and no Code map. Paths through a hidden link now count as the real folder they point to. Checked on 15 live sessions: three that had no folder now get their skill folder; every other session's folder is unchanged.

## 2026-11-19
- **Version 1.2.0: iPhone pages follow your finger.** The screens sit in a row: session drawer ↔ Sessions ↔ Grid. Moving between Sessions and Grid now tracks the finger 1:1 like the drawer, with the next screen sliding in beside it. On release it springs on past about 35 % of the width or on a flick, otherwise it springs back. The drawer and the pages share one curve and one threshold, and the spring is shorter the faster you swipe. Taps that change the page (☰ on Grid, a Grid card, the drawer's Grid link) slide the same way. GPU transforms only, written once per frame. Reduce Motion gets a quick fade.
- **iPhone terminal never scrolls sideways.** When another device holds the session size (a wider grid), the phone now shrinks the font until the grid fits the screen exactly (measured, no minimum). The session's real width is unchanged; touching the terminal still takes the size at the readable font, as before. The terminal box is `overflow-x: hidden` + `touch-action: pan-y`, so every sideways swipe over it goes to page navigation. The key row (Esc/Tab/arrows) scrolls only inside itself and never switches pages. Fixed: the terminal's side padding made it 8 px wider than its box.
- **Claude Code symbols as plain text (iPhone and Mac).** ⏺ was drawn as a colour emoji on iOS (a blue box with a white circle). Terminals now show it as ● in Claude Code's own colour (grey/white, green while working, red on error), and the other symbols that can turn into emoji (⏸ ⏹ ⏵ ✔ ⚠ ➡ …) get the text-presentation selector. Fonts fall back to Apple Symbols / Hiragino Sans before any emoji font, plus `font-variant-emoji: text`. Display only: the session's text is unchanged. Emoji in Claude's answers (✅ ❌ ⭐) stay as they are.
- **iPhone: the drawer belongs to Sessions only.** On Grid, the drawer no longer slides in over the cards: a right swipe, even from the edge, goes back to Sessions, and ☰ goes to Sessions. Sideways scrollers (the key row, wide content) keep the drag until they can't scroll further; a swipe from the left edge always switches. A gesture also survives the element under the finger being re-rendered (the drawer could stall half-open). The drawer list shows the **sun** / **duplicate** tag.
- **Version 1.1.0: the sun.** The session that runs the app is the mother star: fixed in the middle, larger, warm halo, its name, status, last activity and relays today above it. Click the star to open it (right-click for the star menu). Duplicates of its name are labelled **duplicate**; the real one is the current generation of its handoff lineage.
- **Relays.** Messages between sessions are counted (⇄ N today in the list, Simple board and iPhone list/Grid) and drawn on the mesh as 4-second beams between sender and receiver. The mesh only animates while a beam is showing; Reduce Motion gets still beams.
- **Per-project refresh steps.** `extra` entries in `local/session-refresh.json` take `first`, `after` and `flush` (see README). A flush that isn't confirmed in time skips that day's refresh and alerts you. `cwd` starts the new generation in the project folder; `verifyFiles` puts three questions from those files into the verification.
- **Refresh skips say why.** A "you are typing in Mesh" skip now names the source: keyboard/mouse on this Mac, or Mesh input from this window, a remote terminal or a send (with its address and first bytes). The 11-19 night still skipped most sessions after the typing fix; the log will show what keeps the input clock young.

## 2026-11-18
- **Nightly refresh no longer thinks you're typing.** The whole 11-18 night refresh skipped every session with "you are typing in Mesh". Terminal-made bytes (mouse reports while a keep-awake jiggler moved the cursor, focus and device-attribute replies), size claims and local script sends counted as typing. Now only real keys from this Mac, the other Mac or the phone, and sends from another device, do.
- **Terminal size from another device, fixed.** Opening a terminal tab last sized by the other Mac or the phone now takes this window's size right away, without a scroll first. Keys typed while it changes size wait until Claude Code has redrawn (at most about 1.2 s), so the text no longer lands over the old layout.
- **iPhone: swipe to the board.** Right to left shows the session board (Grid), and left to right on the board goes back, like the Mac window. Left to right anywhere else still opens the drawer.
- **iPhone drawer swipe from anywhere.** A swipe to the right opens the session drawer from anywhere, over the terminal too, with a parallax drawer and a smoother snap. The terminal font is crisper (system monospace) with a little more line spacing.
- **Swipe to the session board.** A two-finger swipe from right to left over the Mesh shows the session board (Simple view). Left to right brings the Mesh back.
- **View-only machines.** `peer.json` can list several machines (`mode: "full"` or `"view"`). The old single-peer format still works. View machines (`kind: "ssh-gate"` over an SSH gate, or `kind: "http"`) show their sessions as cards with **Send** and **Stop job** only. They get no terminal, transcript, resume, move or sync. See README → View-only machines.
