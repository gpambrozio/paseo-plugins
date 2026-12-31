# Changelog

Notable changes to `herald`. The other plugins in this repository version separately.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version numbers
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Every version is published to npm
as `@gpambrozio/paseo-herald` and tagged here, so a version is something to install and a line to
read before you move.

## [0.12.0] — 2026-12-31

### Added

- **Summary helpers fail over to other providers when the primary fails.** When the configured
  summarizer fails because of an expired login or 401/403, quota or billing limits, a timeout, an
  empty reply, or an unavailable provider, Herald tries each `provider/model` in
  `summarizer.fallbackProviders`. Before each attempt it checks which providers are available and
  skips ones that recently failed for a few minutes. One deadline, `summarizer.timeoutMs`, covers
  the whole chain, and each attempt gets only the time left. A chain stops when the agent starts a
  new turn or is archived, and when the plugin unloads. Request-local failures, such as an invalid
  primary model, a missing workspace, a workspace with no available directory, a tool-use refusal,
  or a deleted caller agent, stop without trying other providers. Settings › Plugins › Herald ›
  Summaries can add, reorder and remove fallback providers. The providers Paseo lists under
  `metadataGeneration.providers` are tried after them only when *Also try Paseo's metadata
  providers* is turned on, which is off by default. The summary card names the provider that
  actually wrote it. (#143)

### Changed

- **Settings are saved as the fields that changed.** The settings screen sends only the fields an
  edit changed, and the daemon merges them into the saved config. A client still on 0.10.0, or two
  quick edits made from the same screen, no longer reset fields they did not mean to change.

## [0.10.0] — 2026-12-23

### Added

- **Find text in the Herald panel.** Press ⌘F (Ctrl+F on Linux and Windows) or tap the search icon in
  the header and type: every match is highlighted, on the cards of every connected host, and a counter
  says which one you are on. Return or the arrows step through them and scroll each into view, and a
  long command or title opens up when the match is inside it. The list stays where you put it if you
  scroll away while agents come and go, until you step or search again. Escape closes it.

## [0.9.0] — 2026-12-13

### Changed

- **The panel lists what is waiting on every connected host, not only the one the app is showing.**
  Herald speaks for each connected host, but the sidebar count, its quick list and the screen used to
  read just one, so another host's announcement was spoken and then missing from the panel. The count,
  the list and the screen now cover all online hosts, newest first, name the host on each row when
  more than one is connected, open the agent on the host it lives on, and have that host's Herald
  say it again. A host that cannot be read is named in a banner and does not blank the others; a host
  without Herald lists what Paseo flags, with no summary, and a finished turn on a host with an older
  Herald is listed without a summary too. Hosts that are offline are skipped. With one host, or an app
  without the multi-host API, nothing changes. Summaries from another host and the shared mute need that host to
  run Herald 0.9.0 or newer: an older Herald on another host lists with no summary and keeps its own
  mute. *Mute here* now silences every participating host's announcements on the device and stops
  the clip playing at that moment (audio and browser speech), and a render finishing after the mute no
  longer speaks. Each host loads on its own, so a slow host never delays another's rows; a refresh
  that fails after a good answer is reported rather than shown as current; flagged agents and
  workspaces past the first page are found, and a listing too long to finish (ten pages) says so
  instead of claiming nothing is waiting. When a host's Herald reloads, the panel asks it again at
  once, without a late answer from the old one standing in for the new.

## [0.8.0] — 2026-11-30

### Added

- **Optional local neural TTS via Kokoro (`kokoro-cli`).** Under Settings › Plugins › Herald › Speech,
  you can now pick `Local Kokoro (kokoro)` alongside macOS `say` and the browser voice. Install
  [`kokoro-cli`](https://pypi.org/project/kokoro-cli/) (`uv tool install kokoro-cli` or
  `pipx install kokoro-cli`) and run `kokoro setup` once on the daemon to download the ~121 MB voice
  model; Herald checks binary availability on Settings open without invoking `kokoro`, defers voice
  listing until `kokoro` is selected, passes `--speed` explicitly, and searches voices by name,
  locale, or gender.
- **Daemon-side spoken-text normalization for `say` and `kokoro`.** Splits `camelCase` and
  `snake_case` identifiers, expands common developer acronyms and plural initialisms (`PRs`, `APIs`,
  `SDKs`, `LLMs`, `URLs`, etc.), and spells out version numbers and common file extensions before
  rendering audio.

### Changed

- **The default summary prompt now asks for speech-friendly phrasing.** Because Herald stores an
  unmodified default as blank, existing users who never saved their own custom prompt pick up this
  updated default automatically — across all voice sources, including browser voices.

## [0.7.0] — 2026-11-20

**Requires Paseo 0.16.** This version does not load on Paseo 0.15 or older; stay on 0.6.2 until you
update Paseo.

### Changed

- **Herald keeps working after Paseo retires the old way plugins hear about agents.** Herald now
  listens for agents finishing, asking and starting the way Paseo 0.16 expects, ahead of Paseo
  removing the older way next year. Nothing changes in what Herald announces or lists.

## [0.6.2] — 2026-11-20

### Fixed

- **Herald announces finished turns again, with what the agent said.** Since Paseo 0.13 the event
  Herald listens for has carried no messages, so every finished turn looked silent: none was announced,
  and a failed or canceled one was announced without its last words or the request it answered.
  Herald now reads the turn from the agent's history, so it keeps working once Paseo stops sending
  the empty field altogether.

## [0.6.1] — 2026-10-31

### Fixed

- **Herald no longer lists finished agents it has no record of.** An agent Paseo still marked as
  finished but Herald never saw finish showed up as a "Finished" card reading "No summary: this
  happened before Herald was watching this agent", and each one counted toward the number beside
  Herald in the sidebar. Those are left out now. Agents waiting on a question, a permission or an
  error still show, whether or not Herald saw them happen.

## [0.6.0] — 2026-10-07

**Requires Paseo 0.11.** This version does not load on Paseo 0.10 or older; stay on 0.5.1 until you
update Paseo.

### Added

- **The Herald row in the sidebar counts who is waiting for you.** A small number beside it says how
  many agents need you right now, and it goes away when none do. Tap the number for a list of them;
  pick one and Herald opens with that agent's card scrolled into view and outlined. Tapping the row
  itself still opens Herald as before.

### Changed

- **The Herald page is titled "Herald" however you open it.** Opened from the Command Center, its
  title read "herald". Your sidebar order, a hidden Herald row and saved links to it all carry over.
- Settings › Sidebar now shows a generic plugin icon for Herald instead of the megaphone, and the
  page's title no longer has the megaphone beside it. Paseo draws both that way for every plugin on
  its new sidebar.

## [0.5.1] — 2026-09-27

### Changed

- **Removing Herald no longer deletes its settings and its list.** They used to sit inside the folder
  Paseo installs the plugin into, which Paseo deletes when you remove the plugin. They now live in
  `~/.paseo/plugin-data/herald/`, and Herald moves them there the first time it starts.

### Fixed

- **Herald cleans up its summary helpers again on a password-protected Paseo.** Herald removes the
  helper agents it uses to write each announcement, and it did that with whichever `paseo` command
  it found first, which could be an older copy unable to reach Paseo 0.10. The helpers then piled
  up in your agent list. Herald now uses the command that came with the running Paseo first.
- **Herald notices an agent waiting for you within a moment again.** Since Paseo 0.9, Herald had
  stopped hearing Paseo's live agent updates, so it only found out on its regular check every ten
  seconds: announcements came up to ten seconds late, and the Herald panel was just as slow to add
  or clear an agent. Nothing was missed, only delayed. Herald now listens to Paseo's agent updates
  again, on both the announcements and the panel.

## [0.5.0] — 2026-09-23

### Changed

- **Herald no longer announces agents that another agent started.** A subagent, or a worker a
  FirstMate first mate sent off, reports to the agent that started it, and Paseo tells that agent
  when it finishes, fails or needs your permission. You now hear that agent's announcement, in its
  words, instead of both. These agents still appear in the Herald panel, without a spoken summary.
  To hear them as before, turn on *Agents started by another agent* in Herald's settings.
- **Some of those agents' news is not spoken by anyone.** Paseo tells the starting agent only about
  the task it handed over. So when you send a prompt yourself to an agent whose first task is done,
  or when an agent was started without asking to be told when it finishes, its questions and
  results stay in the Herald panel and are not spoken. Turn on *Agents started by another agent* if
  you would rather hear them.

## [0.4.0] — 2026-09-22

### Added

- **A one-line description of the plugin**, shown next to it in Paseo's plugins list, so it is
  clear what it does without opening it.

### Changed

- **Paseo 0.9 or newer is now required.** On 0.8 this version will not load. Staying on 0.8 means
  staying on the previous release, which keeps working.

## [0.3.0] — 2026-09-21

### Added

- **Summary helpers no longer pile up in your history.** Each summary is written by a short-lived
  helper agent, and every one of them used to stay behind as a session you never asked for. Herald
  now deletes each helper the moment its sentence is written, and clears any that were left over
  shortly after the daemon starts — including everything that accumulated before this release. A
  summary still being written is never touched.
- **A switch to keep them anyway**, under Settings › Plugins › Herald › Summaries. Turn *Delete the
  helper when it is done* off when a summary comes out wrong and you want to read what the helper
  was actually asked. It is on by default.

### Changed

- Herald now needs the `paseo` command on the daemon's `PATH`, which is where it normally is. It is
  used only to delete the helpers; without it they simply pile up as before, and nothing else
  changes.

## [0.2.4] — 2026-09-19

### Fixed

- **Installs from npm — verified this time.** 0.2.3 fixed one missing dependency and left a second
  one behind, so the install still failed the same way. Both are gone, and the published package was
  installed on a real daemon to prove it rather than reasoned about.

## [0.2.3] — 2026-09-19

### Fixed

- **Installs from npm.** The npm install added in 0.2.1 never actually worked for Herald: it
  failed while being built, complaining about a missing dependency, and the plugin did not
  install at all. Installing from the repository was unaffected, and so was every version
  already running.

## [0.2.2] — 2026-09-19

### Fixed

- **Loads on Paseo 0.8 again.** 0.8 rejects any manifest key it does not recognise, and the
  previous release added one, so the plugin refused to load there at all. On 0.9 and newer nothing
  was wrong and nothing changes now.

## [0.2.1] — 2026-09-19

### Added

- **Installs from npm.** On Paseo 0.9 and newer,
  `paseo plugin install npm:@gpambrozio/paseo-herald` fetches the plugin from the npm
  registry — no clone, no repository path to remember. Installing from this repository keeps
  working, and nothing about what the plugin does has changed.

## [0.2.0] — 2026-09-17

### Added

- **The summary prompt is yours to edit.** Settings › Plugins › Herald now opens the whole prompt the
  helper is given, so you can ask for shorter sentences, another language, or more detail about the
  things you care about. Herald fills in the agent, the event and what was said wherever you put
  them, and one press restores the original prompt.
- **A settings button in the panel header**, beside refresh, so the voice, the model and the prompt
  are one press away from the list rather than a trip through Settings.

### Changed

- The model that writes the summaries is now picked from the list of your providers' models only. The
  box for typing one by hand is gone; a model you had typed in is kept and still shown.

## [0.1.0] — 2026-09-16

### Added

- **A Herald panel in the sidebar** listing every agent that is waiting on you — a question asked, a
  plan or a permission to approve, a turn finished, a turn failed — with a one-sentence summary of
  what it needs. Tap a row to open that session, or the speaker beside its title to hear it again.
- **Spoken announcements.** When one of those events happens, a small helper agent writes the
  sentence and the Paseo app on your desk speaks it — in the daemon Mac's own voice, which it renders
  and the app plays, or in the browser's voice when the daemon is not a Mac. The desktop app speaks
  on its own; a browser tab speaks once you have pressed *Test voice*; phones can vibrate instead,
  since a plugin cannot yet speak there.
- **A card in the agent's conversation.** The same sentence appears in the agent's own transcript,
  right after the turn or question it is about, with a play icon to hear it again.
- **Settings** for where to speak, which voice source and voice, how fast, which kinds of event to
  announce, and which model writes the summaries — Claude Haiku 4.5 unless you pick another.
