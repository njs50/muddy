# muddy

This is a fork of [gesslar/muddy](https://github.com/gesslar/muddy). It removes
the dependency on npm itself and on the npm `@gesslar` packages. Their source is
copied into `src/vendor`, so nothing runs a build on install.

<p align="center">
  <img src="mud-128.png" alt="muddy logo">
</p>

HEY!

_HEY!_

Do you love [muddler](https://github.com/demonnic/muddler)?? ME TOO!!! If you
_don't_, then you it only stands to reason that you are entirely ignorant of
the amazing work of [@demonnic](https://github.com/demonnic). And that is
inexcusable. Because _he is a god_ and you need to worship at the altar that is
his amazing work.

That said, I wish it weren't written in Java, cos I can't help. `:'(`

But I know a few bars of [JavaScript](https://www.javascript.com/).

I have tried to make **muddy** work as closely to **muddler** as I could.
Maybe it worked, maybe I failed miserably. idfk, it _Works on My Computer™_.

My version is a clean-room implementation and I haven't even peeked at
demonnic's, because, frankly, as implicated above, I am woefully inadequate
for the Java. Which, honestly? I'm fine with.

So, if you want to use **muddy**, the syntax is the same. The structure it
expects is the same. The output is... errr, probably... the same... ish?

I'm not gonna re-teach you how to use an identical cli-based thing, when,
to repeat, the amazing god that is demonnic has already strived... strove...
striven? to do it already and it's great.

The only difference between invoking **muddy** over **muddler** is the cli.

## Immediate Invocation

```shell
npx github:njs50/muddy --help
```

## Install as a dependency, if you want, you don't have to

```shell
npm install github:njs50/muddy
pnpm add github:njs50/muddy
yarn add github:njs50/muddy
```

## Features unique to muddy

### Add modules

muddy can scaffold new modules directly from the command line using `--add`.
This creates the type directory (if needed), adds an entry to the `{type}.json`
with all available fields from the schema pre-filled, and creates an empty
`.lua` file — ready for you to fill in.

```shell
# Add a named script
muddy . --add script --name "My Script"

# Add an alias with auto-generated temp name (new_alias_1, new_alias_2, ...)
muddy . --add alias

# Short form
muddy . -a trigger --name "Health Warning"
```

Valid types: `alias`, `key`, `script`, `timer`, `trigger`.

### Ignore patterns

muddy supports an `ignore` field in your `mfile` that lets you exclude files
from both module collection and resource injection. This is not available in
muddler.

Add an `ignore` array to your `mfile` with glob patterns:

```json
{
  "package": "MyPackage",
  "version": "1.0.0",
  "ignore": ["**/drafts/**", "**/wip/**", "**/experimental_*"]
}
```

Patterns are matched against relative paths within `src/`. They apply to:

- **Module collection** — any `scripts.json`, `aliases.json`, etc. matching an
  ignore pattern will be skipped entirely, along with their associated Lua files.
- **Resource injection** — any files under `src/resources/` matching an ignore
  pattern will not be copied into the `.mpackage`.

Standard glob syntax is supported (e.g. `*`, `**`, `?`). If `ignore` is omitted
or empty, all files are included as usual.

### Watch mode

Run muddy with `-w` (or `--watch`) to build once and then rebuild
automatically whenever a file in `src/` or your `mfile` changes.

```shell
muddy . --watch
```

While watch mode is running, a few keys are available:

- **`r`** — force a rebuild immediately, without waiting for a file change.
- **`Ctrl+C`** / **`Ctrl+D`** — quit watch mode and restore the terminal.
  **`q`** is a convenience alias for the same.

### Version management

muddy can bump, print, or set the semantic version in your `mfile` directly,
without the clean-tree-and-commit requirements of `npm version`.

```shell
# Bump
muddy version patch          # 1.2.3 -> 1.2.4
muddy version minor          # 1.2.3 -> 1.3.0
muddy version major          # 1.2.3 -> 2.0.0

# Print the current version (plain stdout — friendly to $(…) capture)
muddy version current

# Set explicitly
muddy version set 4.5.6

# Keep a sibling package.json in sync with the version just written
muddy version patch --package
muddy version set 4.5.6 --package
```

The mfile is rewritten in place via a targeted regex, so existing formatting
(quote style, spacing, key order) is preserved. No git commit or tag is
created — that's left entirely up to you.

Pass `--package` to also write the new version into a `package.json` in the
same directory, using the same formatting-preserving rewrite. If there's no
`package.json` (or it has no `version` key), the mfile is still bumped and you
get a warning that nothing was synced; add `--no-warn` to suppress it.

### Unpack an mpackage or a module

**muddy** also runs in reverse: hand it a built `.mpackage`, or the `.xml`
Mudlet saves for a module, and it explodes it back into an editable muddy
project — `src/<type>/` definitions, their `.lua` files, nested folders,
resources, and a reconstructed `mfile`. A module `.xml` is the same package
document the zip carries. Muddy, but backwards. (Yes, a bit like
[DeMuddler](https://github.com/Edru2/DeMuddler) — imitation is the sincerest
form, and all that.)

```shell
# Unpack into ./MyPackage (named after the file)
muddy unpack MyPackage.mpackage

# ...or into a directory you name
muddy unpack MyPackage.mpackage some/where

# A Mudlet module .xml, named after the file
muddy unpack MyModule.xml

# The same, restoring version, author, title, and description from a config.lua
muddy unpack MyModule.xml --config config.lua
```

A `config.lua` beside the module is read on its own, and its version, author,
title, and description land in `mfile`. Pass `--config` to use a metadata file
somewhere else. With neither, the package name is the file name.

It reconstructs the project the way you'd expect — definitions, scripts,
load-order within each list, folders, resources, and metadata all come back —
including pattern types, key chords, trigger highlights, and event handlers.
Each `<type>.json` lists its level's scripts, groups, and folders in the order
they appear in the package, and a rebuild emits them in that order. A name a
sibling already has, or whose `.lua` or folder the directory already holds
(ignoring case, so `Foo` and `foo` clash), gets a `-2` suffix on its file or
folder, and `displayName` keeps the name Mudlet shows. Edit and rebuild like any muddy project.

Two conveniences come along for the ride:

- **A ready-to-go helper.** By default, unpack drops a
  `<Package>.MuddyHelper.lua` beside your `mfile`, pre-wired to the directory you
  just unpacked into. Plunk it into Mudlet (below the [Muddy](#muddy-the-mpackage)
  package in the Scripts tree) and you're hot-reloading immediately — no
  hand-rolled watcher required. Pass `--no-helper` to skip it. _If you don't
  know what I'm talking about, maybe it's because you haven't read ahead. But
  everything will be okay, because once you've read the next section, you can
  reverse engineer your brain to complete understanding. This is by design. Are
  you wanting more? There's more._
- **Sensible description handling.** The build folds `mfile.description` (or, if
  it's empty, your `README.md`) into the package, and the two are
  indistinguishable afterwards. By default the description is restored verbatim
  into `mfile`; if it's really docs, pass `--readme` to write it to `README.md`
  instead. By intent, never by guesswork.

## Muddy the mpackage

You can also hot-reload your packages in Mudlet by installing the Muddy
mpackage. Edit your source, rebuild it, or let it rebuild automatically in
watch mode, and Muddy will see it, uninstall your current package, and then
reinstall it for you. Neat, huh?

To install, simply run:

```lua
lua installPackage("https://github.com/gesslar/Muddy/releases/latest/download/Muddy.mpackage")
```

Once installed in Mudlet, open the package manager (Alt-O) and check out the
documentation to see how to use it!

## Post Hocktuah

Also, shout out to [@Edru2](https://github.com/Edru2) for
[DeMuddler](https://github.com/Edru2/DeMuddler) which is just sex on a stick.

Which is exactly how everybody likes their sex, yes? Yes. Okay.

## Postmate

_did you know there's a javascript.com?? I just found that out. holy shit._

## License

This fork is released under the [0BSD](LICENSE.txt), the same license as
[gesslar/muddy](https://github.com/gesslar/muddy).

This package includes third-party components under their own licenses.
`@gesslar/actioneer`, `@gesslar/colours`, `@gesslar/toolkit`, and
`@gesslar/uglier` are copied into `src/vendor` so installing this package
does not build or fetch those modules.

| Dependency | License |
| --- | --- |
| [@gesslar/actioneer](https://github.com/gesslar/actioneer) | 0BSD |
| [@gesslar/colours](https://github.com/gesslar/colours) | 0BSD |
| [@gesslar/toolkit](https://github.com/gesslar/toolkit) | 0BSD |
| [@gesslar/uglier](https://github.com/gesslar/uglier) | 0BSD |
| [adm-zip](https://github.com/cthackers/adm-zip) | MIT |
| [chokidar](https://github.com/paulmillr/chokidar) | MIT |
| [commander](https://github.com/tj/commander.js) | MIT |
| [json5](https://github.com/json5/json5) | MIT |
| [supports-color](https://github.com/chalk/supports-color) | MIT |
| [xmlbuilder2](https://github.com/oozcitak/xmlbuilder2) | MIT |
| [yaml](https://github.com/eemeli/yaml) | ISC |
