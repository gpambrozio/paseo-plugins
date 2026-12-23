# Changelog

Notable changes to `skills`. The other plugins in this repository version separately.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version numbers
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Every version is published to npm
as `@gpambrozio/paseo-skills` and tagged here, so a version is something to install and a line to
read before you move.

## [0.6.0] — 2026-12-22

### Changed

- **The composer pill's popover now scrolls.** It used to draw plain content into a host
  surface that did not scroll at all — on desktop or mobile a long skill list ran off the
  bottom of the surface with no way to move it, and opening a skill detail far down the list
  hid its back link and **Invoke**. The popover Frame now renders a sheet-aware SDK ScrollView
  that owns only the skill list, while the header row (title + **Open tab**) and search bar
  stay pinned above it, so a detail always opens at the top of the surface — 440 points tall on
  the desktop popover, 80% of the window height on the mobile bottom sheet.
- **Raises the minimum Paseo version to 0.20.0.** The popover's scrolling fix needs plugin-owned
  scroll: the host only hands the plugin a bounded, non-scrolling canvas from 0.20.0 on, so the
  plugin renders its own ScrollView over the list. On
  0.13.0–0.19.x the host already scrolls and pads popover content, so this version will not load
  there — it would double-scroll instead. The pinned SDK moved with it: `@getpaseo/plugin`,
  `@getpaseo/client` and `@getpaseo/protocol` are now pinned to 0.20.0 exactly. The list now
  scrolls on mobile too — root and wrapper use `flex: 1` + `minHeight: 0` inside the host's
  surface (440 points on the desktop popover, 80% of the window height on the mobile sheet), so
  they never collapse under a shrink-to-fit popover — instead of rendering nothing but the
  search bar.
- **Moves the Markdown test fixture to Paseo 0.20.0** (`packages/app/src/` at commit
  `9859141ab5edeee07ab516303b527d9da64e7d6a`, hash-checked in `test/paseo-markdown.ts`) and
  re-checks its parser pins against Paseo 0.20.0's lockfile — all unchanged
  (`mdast-util-from-markdown` 2.0.3, `micromark` 4.0.2, …).
- **The popover's search bar no longer sits over a detail, and the first tap after focusing it
  works.** The search bar renders only with the skill list — opening a skill detail takes it
  away, and going back restores it with its text. And with the keyboard up, the first tap on a
  result now opens it instead of only dismissing the keyboard
  (`keyboardShouldPersistTaps="handled"` on the popover's ScrollView).

## [0.5.0] — 2026-12-13

### Changed

- **The Skills tab renders a skill's `SKILL.md` as Markdown.** Headings, lists, code blocks, tables
  and links now draw with Paseo's own Markdown component, the one the chat uses, from
  `@getpaseo/plugin/client/ui`. The composer popover keeps its six-line plain-text preview.
- **Remote images in a skill stay inert until you choose to load them.** A skill's text is
  untrusted, and the Markdown component fetches images as soon as they mount. Inline and
  reference-style images are shown as a link (`Image: alt`) that you can open on purpose. Examples inside code fences and inline code are left as written. HTML is not
  rendered: a block containing any is shown as plain text, exactly as written.
- **Relative links and images resolve against the skill's own directory.** `references/guide.md`
  now points at the file next to the `SKILL.md`, not at a same-named file in the workspace. A
  destination that cannot be resolved accurately (absolute or protocol-relative paths, a path that
  leaves the filesystem root, an unknown scheme) is shown as plain text instead of a link. So is a
  block with a file path in its prose or code spans, such as `references/guide.md`, or a
  backticked dot name such as `.gitignore` or `config/.editorconfig`, which Paseo would otherwise
  link to the workspace. A path between typographic or CJK quotes (`“README.md”`) counts too. A
  reference definition that such a plain-text block uses stays visible as plain text, so its
  destination can still be read. A backticked dot name starting with punctuation (`config/.「設定」`) is shown as written too.
- **The text is parsed with the parser Paseo uses before anything is changed.** Images, links and
  reference definitions are found by `mdast-util-from-markdown` (now a runtime dependency, about
  200 KB in the client bundle, pinned to the versions Paseo 0.13.0 ships), so definitions inside
  block quotes or with the destination on the next line are handled, and code blocks, indented ones
  included, are copied exactly as written, with the same indentation and the same number of blocks.
  A block that cannot be shown safely as Markdown is shown as plain text, exactly as written.
- **Requires Paseo 0.13.0 or newer** (was 0.9.0), the first release whose plugin SDK exports
  `Markdown`.

## [0.4.0] — 2026-10-01

### Added

- **Hermes agents get their skill files scanned off disk.** A Hermes agent's Skills tab and pill
  popover now list every skill in `~/.hermes/skills` (or `$HERMES_HOME/skills`) with its origin,
  its path, and its full text — the same treatment Claude and Codex already had — instead of only
  the session commands Hermes reports over ACP. Hermes keeps skills in category folders as well
  as flat ones (`productivity/docx` alongside a linked `paseo`), so the scan reads both levels,
  skipping the directories Hermes itself excludes — at both levels, so an excluded name posing
  as a flat skill never lists and never shadows a live one. The skills were always usable by the
  agent; this only makes them visible in the panel.

## [0.3.0] — 2026-09-26

### Changed

- **The Skills pill opens a popover above the composer instead of a new tab.** It lists the same
  skills the Skills tab does, with the same search. Pick one to see a short summary of it, type any
  arguments and press **Invoke** — it is sent exactly as it is from the tab, and the popover closes
  so you can watch the agent start. **← All skills** goes back to the list, and **Open tab** at the
  top right opens the full Skills tab as the pill used to, where the whole skill is shown. The pill
  still shows how many skills there are.

## [0.2.1] — 2026-09-23

### Fixed

- **The Skills pill reaches agents created after the plugin loaded.** Paseo 0.9 changed
  `agents.subscribe()` to a local listener that no longer asks the daemon for agent data, so the
  pill only covered agents that existed at load; a new session had none until the plugin was
  reloaded. On 0.9 clients the pill now opens its own agent observation
  (`agents.list({ subscribe: {} })`) and follows its snapshots and updates; an 0.8 client keeps the
  previous listen-and-seed behaviour, because sending `subscribe` from there would replace the
  app's own agent subscription.

## [0.2.0] — 2026-09-22

### Added

- **A one-line description of the plugin**, shown next to it in Paseo's plugins list, so it is
  clear what it does without opening it.

### Changed

- **Paseo 0.9 or newer is now required.** On 0.8 this version will not load. Staying on 0.8 means
  staying on the previous release, which keeps working.

## [0.1.3] — 2026-09-19

### Fixed

- **Loads on Paseo 0.8 again.** 0.8 rejects any manifest key it does not recognise, and the
  previous release added one, so the plugin refused to load there at all. On 0.9 and newer nothing
  was wrong and nothing changes now.

## [0.1.2] — 2026-09-19

### Added

- **Installs from npm.** On Paseo 0.9 and newer,
  `paseo plugin install npm:@gpambrozio/paseo-skills` fetches the plugin from the npm
  registry — no clone, no repository path to remember. Installing from this repository keeps
  working, and nothing about what the plugin does has changed.

## [0.1.1] — 2026-09-16

### Fixed

- **The Skills pill is back above the composer.** It vanished on Paseo 0.8.0, which changed the way
  a plugin adds one. Nothing else about it has changed: it still counts what the panel will list,
  and pressing it still opens that agent's skills. ⌘K and **Skills** worked throughout, if you need
  the panel before you update.

## [0.1.0] — 2026-09-08

The first numbered release. The plugin itself is older than this entry — it simply had no version
until now, so everything it does is listed here rather than split across releases it never had. See
the git history for how each part arrived.

### Added

- **A Skills pill above an agent's composer**, badged with how many skills that agent can use. Press
  it for the full list. ⌘K and **Skills** reaches the same panel, with a workspace tab holding an
  agent in focus.
- **Every skill the agent can actually use, grouped by where it comes from** — the project, the
  repository, your personal folder, your machine, or a plugin — so two skills with the same name are
  told apart by origin rather than guessed at. A search box filters by name and description.
- **What a skill actually says.** Opening one shows its description, the file it lives in, and its
  full instructions as written. **Copy path** takes the location, for when you want to edit it.
- **Invoke, with optional arguments.** Runs the skill on the agent you opened the panel from, and
  takes you to that agent so you can watch it work. A double press cannot send it twice.
- **Skills the agent can use but you cannot run yourself** are listed with a note saying so, instead
  of a button that would not have worked.
- **Works with every provider.** Claude and Codex additionally have their skill files read from
  disk, which is what gives a skill its origin, its location, and its full text; every other
  provider lists what its running session reports — a name, a description, and an argument hint.
- **Requires Paseo 0.8.0 or newer**, on the computer running the daemon *and* on whatever you view
  the panel in. On anything older the plugin reports itself as incompatible rather than half
  working.
