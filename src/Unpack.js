import {ActionBuilder as AB, ACTIVITY, ActionRunner as AR} from "@gesslar/actioneer"
import c from "@gesslar/colours"
import {DirectoryObject, FileSystem, Sass, Util, Valid} from "@gesslar/toolkit"
import AdmZip from "adm-zip"
import {mkdtempSync} from "node:fs"
import os from "node:os"
import path from "node:path"
import {create} from "xmlbuilder2"

import Disk from "./Disk.js"
import Helper from "./Helper.js"
import Lua from "./Lua.js"
import {
  KEY_CODE_NAMES,
  KEY_MODIFIER_NAMES,
  KEY_UNKNOWN,
} from "./modules/KeyCode.js"
import Mfile from "./modules/Mfile.js"
import {PATTERN_TYPE_NAMES} from "./modules/Trigger.js"
import Type from "./Type.js"

/**
 * Type imports.
 *
 * @import {FileObject, Glog} from "@gesslar/toolkit"
 */

let /** @type {Glog} */ glog

/**
 * Stands in for `&` while xmlbuilder2 parses (see {@link shieldEntities}).
 * A private-use code point, so it can't collide with real markup.
 */
const AMP = "\uE000"

const ENTITIES = Object.freeze({amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'"})

/**
 * Hides every entity reference from xmlbuilder2 before parsing.
 *
 * xmlbuilder2 can't hand element text back verbatim. Its reader decodes
 * `&amp;#160;` twice, down to a bare NBSP, and its object format re-escapes
 * `<`, `>` and `&` on the way out. A script full of HTML entities would
 * unpack altered (#88). Swapping each `&` for {@link AMP} leaves the
 * references in the text untouched, and {@link text} decodes them itself, once.
 * Any literal AMP already in the XML is turned into a character reference
 * first, so it survives too.
 *
 * @param {string} xml - The raw package XML
 * @returns {string} The XML with every `&` replaced by {@link AMP}
 */
const shieldEntities = xml =>
  xml.replaceAll(AMP, "&#57344;").replaceAll("&", AMP)

/**
 * Decodes the entity references {@link shieldEntities} left in a value, in a
 * single pass. An unknown named entity, a character reference outside the
 * Unicode scalar range, or a bare `&` keeps its literal text. That is how a
 * raw `&nbsp;` in a package built by an older muddy comes back.
 *
 * @param {string} value - Shielded text
 * @returns {string} The decoded text
 */
const decodeEntities = value =>
  value.replace(/\uE000(?:(?:#x([0-9a-fA-F]+)|#(\d+)|(\w+));)?/g, (match, hex, dec, name) => {
    if(hex || dec) {
      const point = hex ? parseInt(hex, 16) : parseInt(dec, 10)

      // Lone surrogates can't be written out as UTF-8, so they stay literal.
      if(point <= 0x10FFFF && (point < 0xD800 || point > 0xDFFF))
        return String.fromCodePoint(point)
    } else if(name && Object.hasOwn(ENTITIES, name)) {
      return ENTITIES[name]
    }

    // Anything undecoded, a bare `&` included, keeps its literal text.
    return `&${match.slice(AMP.length)}`
  })

/**
 * Reads the text of an element parsed by xmlbuilder2's object format. Empty
 * elements (`<foo/>`) parse to `{}`, populated ones to their string content.
 *
 * @param {unknown} value - The parsed element value
 * @returns {string} The element text, or "" when empty
 */
const text = value => typeof value === "string" ? decodeEntities(value) : ""

/**
 * Reads an attribute of an element parsed by xmlbuilder2's object format.
 * {@link shieldEntities} covers attribute values too, so they need the same
 * decoding as element text. Otherwise `isOffsetTimer="&#121;es"` would no
 * longer read as "yes".
 *
 * @param {unknown} node - The parsed element
 * @param {string} name - The attribute name, without the `@` prefix
 * @returns {string|undefined} The decoded value, or undefined when absent
 */
const attr = (node, name) => {
  const value = node?.[`@${name}`]

  return typeof value === "string" ? decodeEntities(value) : undefined
}

/**
 * Reads a child element's text by tag, falling back into xmlbuilder2's
 * mixed-content `"#"` array.
 *
 * When an element interleaves leaf and group children — e.g. a Mudlet export
 * of a folder that holds both scripts and subfolders — its own scalar fields,
 * `<name>` included, are pushed into `"#"` alongside the children rather than
 * surfacing as direct keys. A plain `node.name` then reads `undefined`, and the
 * folder unpacks to an empty directory name. Look in `"#"` too so the name
 * survives. Mirrors how {@link Unpack.#childrenOf} reads the same form.
 *
 * @param {unknown} node - The parsed element
 * @param {string} key - The child tag to read (e.g. "name")
 * @returns {string} The element text, or "" when absent
 */
const field = (node, key) => {
  if(!node || typeof node !== "object")
    return ""

  if(key in node)
    return text(node[key])

  if(Array.isArray(node["#"])) {
    const hit = node["#"].find(
      entry => entry && typeof entry === "object" && key in entry
    )

    if(hit)
      return text(hit[key])
  }

  return ""
}

/**
 * Folds xmlbuilder2's mixed-content `"#"` entries back into one object, so a
 * module's fields read as direct keys whichever form it parsed into. The first
 * occurrence of a tag wins, as {@link field} does. Child modules are read
 * separately by {@link Unpack.#childrenOf}, which keeps their order.
 *
 * @param {object} node - The parsed element
 * @returns {object} The element with its `"#"` fields lifted to the top
 */
const fields = node => {
  if(!Array.isArray(node?.["#"]))
    return node

  const entries = node["#"].filter(entry => entry && typeof entry === "object")

  return Object.assign({}, ...entries.reverse(), node)
}

/** Lua 5.1's single-character string escapes. */
const LUA_ESCAPES = Object.freeze({
  a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
  "\\": "\\", "\"": "\"", "'": "'", "\n": "\n",
})

/**
 * Decodes the escapes in the body of a quoted Lua 5.1 string. `\ddd` names a
 * byte, so the work is done on the UTF-8 bytes and decoded back at the end,
 * letting a multi-byte character spelled as escapes come out whole. Lua turns
 * any other escaped character into itself; a `\ddd` past 255 is a Lua error,
 * so it is left as written.
 *
 * @param {string} body - The text between the quotes
 * @returns {string} The string's value
 */
const decodeLuaEscapes = body => {
  const bytes = Buffer.from(body, "utf8").toString("latin1")
  const decoded = bytes.replace(/\\(\d{1,3}|[\s\S])/g, (match, escape) => {
    if(/^\d/.test(escape)) {
      const byte = Number(escape)

      return byte <= 255 ? String.fromCharCode(byte) : match
    }

    return LUA_ESCAPES[escape] ?? escape
  })

  return Buffer.from(decoded, "latin1").toString("utf8")
}

/**
 * Normalizes an xmlbuilder2 object-format value into an array. A single child
 * parses to an object, multiple children to an array; this collapses both.
 *
 * @param {unknown} value - The parsed value
 * @returns {Array<unknown>} The value as an array
 */
const arr = value =>
  value === undefined || value === null
    ? []
    : Array.isArray(value) ? value : [value]

/**
 * Reads a Mudlet list container (e.g. `<regexCodeList><string>..</string>`)
 * into an array of strings.
 *
 * @param {unknown} container - The list container element
 * @param {string} tag - The repeated child tag name (e.g. "string")
 * @returns {Array<string>} The list values
 */
const listOf = (container, tag) => arr(container?.[tag]).map(text)

/**
 * Unpacks a Mudlet package back into a muddy project — the inverse of the
 * Muddy package builder.
 *
 * A `.mpackage` is a zip of the MudletPackage XML, a `config.lua`, and any
 * resource files. A module `.xml` is that same document on its own: Mudlet
 * does not require the metadata, so a `config.lua` is read when one is
 * passed with `--config` or sitting beside the `.xml`. Either way the XML
 * is parsed into per-type module trees and
 * written back out as the `src/<kind>/<kind>.json` + `.lua` layout muddy
 * consumes. Resources, the icon, and package metadata (mfile, README) are
 * reconstructed from whatever the input actually carried.
 */
export default class Unpack {
  /** @type {DirectoryObject} */
  #temp
  /** @type {DirectoryObject} */
  #projectDirectory
  /** @type {{ helper: boolean, readme: boolean, config: FileObject|null }} */
  #options
  /**
   * Names taken in each directory so far, keyed by path, then by lower-cased
   * name so the project works on case-insensitive filesystems too.
   *
   * @type {Map<string, Map<string, {as: "directory"|"file", name: string, owner: string, definition?: object, script?: string}>>}
   */
  #claims = new Map()
  /**
   * JSON entries gathered for each directory, written once every module has
   * been placed, so the folders in one directory share one JSON file.
   *
   * @type {Map<string, {directory: DirectoryObject, kind: string, entries: Array<object>}>}
   */
  #pending = new Map()

  /**
   * Unpacks an mpackage, or a Mudlet module `.xml`, into a project directory.
   *
   * @param {FileObject} mpackageFile - The `.mpackage` archive, or module `.xml`, to unpack
   * @param {DirectoryObject} projectDirectory - The target project directory
   * @param {Glog} log - Logger instance for output
   * @param {object} [options] - Unpack options
   * @param {boolean} [options.helper=true] - Emit a MuddyHelper.lua watcher script
   * @param {boolean} [options.readme=false] - Write the package description to README.md instead of mfile
   * @param {FileObject|null} [options.config=null] - `config.lua` to read when unpacking a module `.xml`
   * @returns {Promise<DirectoryObject>} The populated project directory
   * @throws {Sass} If the package cannot be processed
   */
  async run(mpackageFile, projectDirectory, log, options={}) {
    Valid.type(mpackageFile, "FileObject")
    Valid.type(projectDirectory, "DirectoryObject")
    Valid.type(log, "Glog")
    Valid.type(options, "Object|Null")

    const {helper=true, readme=false, config=null} = options ?? {}

    if(config !== null)
      Valid.type(config, "FileObject")

    this.#options = {helper, readme, config}
    this.#projectDirectory = projectDirectory

    const temp = mkdtempSync(path.join(os.tmpdir(), "unmuddy-"))
    this.#temp = new DirectoryObject(temp)

    glog = log

    const builder = new AB(this)
    const runner = new AR(builder)

    try {
      return await runner.run({mpackageFile})
    } catch(error) {
      throw Sass.new("Executing Muddy unpacking.", error)
    }
  }

  /**
   * Configures the action builder with the processing pipeline steps.
   *
   * @param {AB} builder - Builder instance
   */
  async setup(builder) {
    try {
      builder
        .do("Stage the package", this.#extractMpackage)
        .do("Find config.lua", this.#findConfigLua)
        .do("Get the mpackage name", this.#getMpackageName)
        .do("Find the package XML file", this.#findPackageXml)
        .do("Setup the source directory", this.#setupSourceDirectory)
        .do("Unpack modules", this.#unpackModules)
        .do("Reconstruct resources", this.#reconstructResources)
        .do("Reconstruct mfile", this.#reconstructMetadata)
        .do("Emit helper", ACTIVITY.IF, () => this.#options.helper, this.#emitHelper)
        .do("Announce completion", this.#announceCompletion)
        .done(this.#cleanUp)
    } catch(error) {
      throw Sass.new("Building the action.", error)
    }
  }

  /**
   * A module `.xml` is the MudletPackage document itself. Anything else is a
   * `.mpackage` zip.
   *
   * @private
   * @param {FileObject} file - The file being unpacked
   * @returns {boolean} Whether the file is a module XML document
   */
  #isModuleXml = file => file.extension.toLowerCase() === ".xml"

  /**
   * Stages the package for the steps that follow.
   *
   * A `.mpackage` is extracted into the temporary work directory. A module
   * `.xml` is used in place: there is no archive to open. Metadata comes
   * from `--config`, or from a `config.lua` beside the `.xml`.
   *
   * @private
   * @param {object} ctx - The context object
   * @returns {object} The context object
   * @throws {Sass} If `--config` is given for a `.mpackage`
   */
  #extractMpackage = ctx => {
    const {mpackageFile} = ctx

    if(this.#isModuleXml(mpackageFile)) {
      glog.info(c`Reading module {<B}${mpackageFile.name}{B>}`)

      ctx.moduleXml = true
      ctx.xmlFile = mpackageFile

      return ctx
    }

    if(this.#options.config) {
      throw Sass.new(
        "--config applies to a module .xml. A .mpackage already includes its metadata."
      )
    }

    glog.info(c`Extracting {<B}${mpackageFile.name}{B>}`)
    new AdmZip(mpackageFile.path).extractAllTo(this.#temp.path, true)

    return ctx
  }

  /**
   * The metadata file for a module `.xml`. `--config` wins. Otherwise a
   * `config.lua` in the same directory is used when one is there.
   *
   * @private
   * @param {FileObject} xmlFile - The module XML
   * @returns {Promise<FileObject|null>} The metadata file, or null when the module has none
   * @throws {Sass} If `--config` names a file that is not there
   */
  #moduleConfig = async xmlFile => {
    const chosen = this.#options.config

    if(chosen) {
      if(!(await chosen.exists))
        throw Sass.new(`No metadata file '${chosen.path}'.`)

      return chosen
    }

    const beside = xmlFile.parent.getFile("config.lua")

    return await beside.exists ? beside : null
  }

  /**
   * Reads package metadata into `configData`.
   *
   * A `.mpackage` always carries `config.lua`. A module `.xml` uses `--config`
   * when that was passed, and otherwise a `config.lua` in the same directory.
   * With neither, the file name is the whole of the metadata, written as a
   * one-field `config.lua` so the rest of the pipeline stays the same.
   *
   * @private
   * @param {object} ctx - The context object
   * @returns {Promise<object>} Context with `configData` (trimmed file text)
   * @throws {Sass} If an archive has no config.lua, or a supplied metadata file is missing
   */
  #findConfigLua = async ctx => {
    if(ctx.moduleXml) {
      const configFile = await this.#moduleConfig(ctx.mpackageFile)

      if(!configFile) {
        ctx.configData = `mpackage = ${Lua.longString(ctx.mpackageFile.module)}\n`

        return ctx
      }

      ctx.metadataFile = configFile
      glog.info(c`Reading {other}${configFile.name}{/}`)

      ctx.configData = (await configFile.read()).trim()
      glog.success(c`Found {other}${configFile.name}{/}`)

      return ctx
    }

    glog.info(c`Looking for {other}config.lua{/}`)

    const configLua = this.#temp.getFile("config.lua")

    if(!(await configLua.exists))
      throw Sass.new("No 'config.lua' found in .mpackage archive.")

    ctx.configData = (await configLua.read()).trim()

    glog.success(c`Found {other}config.lua{/}`)

    return ctx
  }

  /**
   * Extracts the package name from the `mpackage` field of config.lua.
   *
   * A supplied metadata file for a module may omit that field. The file name
   * stands in for it. An archive's config.lua has to carry it.
   *
   * @private
   * @param {object} ctx - The context object
   * @returns {object} Context with `packageName`
   * @throws {Sass} If an archive's config.lua has no `mpackage` field
   */
  #getMpackageName = ctx => {
    // A module with no metadata file already has its name staged as config
    // data. Announcing a config.lua there would be describing a file we invented.
    if(!ctx.moduleXml || ctx.metadataFile)
      glog.info("Extracting package name from config.lua")

    const {mpackage} = this.#parseConfig(ctx.configData)

    if(mpackage) {
      ctx.packageName = mpackage
    } else if(ctx.moduleXml) {
      ctx.packageName = ctx.mpackageFile.module
      glog.info(
        c`No {other}mpackage{/} field in the metadata; ` +
        c`using {other}${ctx.packageName}{/}`
      )
    } else {
      throw Sass.new("No 'mpackage' field found in config.lua")
    }

    glog.success(c`Package name is {other}${ctx.packageName}{/}`)

    return ctx
  }

  /**
   * Locates the `<packageName>.xml` MudletPackage file in the extracted archive.
   *
   * @private
   * @param {object} ctx - The context object
   * @returns {Promise<object>} Context with `xmlFile`
   * @throws {Sass} If the named XML file is not found in the archive
   */
  #findPackageXml = async ctx => {
    // A module .xml is the document itself, already chosen while staging.
    if(ctx.xmlFile)
      return ctx

    const {packageName} = ctx
    const fileName = `${packageName}.xml`

    glog.info(c`Looking for {other}${fileName}{/}`)

    const xmlFile = this.#temp.getFile(fileName)
    if(!(await xmlFile.exists))
      throw Sass.new(`No package file ${fileName} found in .mpackage archive`)

    glog.success(c`Found {other}${fileName}{/}`)

    ctx.xmlFile = xmlFile

    return ctx
  }

  /**
   * Creates the project `src/` directory and adds it to the context.
   *
   * @private
   * @param {object} ctx - The context object
   * @returns {Promise<object>} Context with `srcDirectory`
   */
  #setupSourceDirectory = async ctx => {
    const srcDirectory = this.#projectDirectory.getDirectory("src")
    await srcDirectory.assureExists({recursive: true})

    ctx.srcDirectory = srcDirectory

    glog.success(c`Created {other}${ctx.srcDirectory.path}{/}`)

    return ctx
  }

  /**
   * Parses the MudletPackage XML and writes every module type back into the
   * `src/<kind>/` layout.
   *
   * @private
   * @param {object} ctx - The context object (with `xmlFile` and `srcDirectory`)
   * @returns {Promise<object>} The context object
   */
  #unpackModules = async ctx => {
    const {xmlFile, srcDirectory} = ctx

    glog.info(c`Parsing {other}${xmlFile.name}{/}`)

    const xml = await xmlFile.read()
    const root = create(shieldEntities(xml)).end({format: "object"}).MudletPackage ?? {}

    for(const kind of Type.PLURAL) {
      const single = Type.TO_SINGLE[kind]
      const pkg = root[Type.PACKAGES[kind]]
      const nodes = this.#childrenOf(pkg, single)

      if(nodes.length === 0)
        continue

      glog.info(c`Unpacking {${kind}}${kind}{/}`)

      const kindDirectory = srcDirectory.getDirectory(kind)
      await this.#writeNodes(single, kind, nodes, kindDirectory)
      await this.#writePending()
    }

    return ctx
  }

  /**
   * Collects the child module nodes of a package or group element, tagging
   * each as a leaf or a folder.
   *
   * xmlbuilder2's object format collapses siblings to per-tag keys
   * (`{ScriptGroup: [...], Script: [...]}`) only when each tag forms a
   * contiguous run — which is all muddy ever emits. Key order follows the
   * document, so a script that follows every folder stays after them.
   * Packages from muddler or a Mudlet export can interleave leaves and
   * folders, and those parse into a mixed-content `"#"` array preserving
   * document order. Handle both, so any package round-trips rather than
   * silently extracting to nothing.
   *
   * @private
   * @param {object} node - The parent package/group element
   * @param {string} single - The singular module type (e.g. "script")
   * @returns {Array<{node: object, isFolder: boolean}>} The child nodes
   */
  #childrenOf = (node, single) => {
    if(!node || typeof node !== "object")
      return []

    const leafTag = Util.capitalize(single)
    const groupTag = `${leafTag}Group`
    const tag = (entry, isFolder) =>
      arr(entry).map(n => ({node: n, isFolder}))

    // Mixed-content form: each "#" entry is one element, in document order.
    if(Array.isArray(node["#"])) {
      return node["#"].flatMap(entry => [
        ...tag(entry[leafTag], false),
        ...tag(entry[groupTag], true),
      ])
    }

    // Contiguous runs collapse to one key per tag, in document order. Listing
    // the leaves first would move a trailing script ahead of the folders.
    const ordered = []

    for(const [key, value] of Object.entries(node)) {
      if(key === leafTag)
        ordered.push(...tag(value, false))
      else if(key === groupTag)
        ordered.push(...tag(value, true))
    }

    return ordered
  }

  /**
   * Writes a level of module nodes into a directory: leaf modules become JSON
   * entries plus `.lua` files in this directory, folders recurse into
   * subdirectories named after the folder.
   *
   * @private
   * @param {string} single - The singular module type
   * @param {string} kind - The plural module type
   * @param {Array<{node: object, isFolder: boolean}>} nodes - Nodes at this level
   * @param {DirectoryObject} directory - The directory for this level
   * @returns {Promise<void>}
   */
  #writeNodes = async(single, kind, nodes, directory) => {
    const entries = this.#entriesFor(kind, directory)
    const listed = new Set()

    for(const {node, isFolder} of nodes) {
      const name = this.#listName(
        listed, directory, field(node, "name"), isFolder
      )
      const placement = isFolder && this.#directoryFor(directory, name)

      if(placement) {
        // The folder's entry takes its place in the list, so the build can
        // place it where the XML had it.
        entries.push(await this.#declareFolder(
          single, kind, node, directory, name
        ))

        await this.#writeNodes(
          single, kind, this.#childrenOf(node, single),
          directory.getDirectory(name)
        )

        continue
      }

      entries.push(
        await this.#writeDefinition(
          single, kind, node, isFolder, directory, name
        )
      )
    }
  }

  /**
   * The JSON entries for a directory, starting a list on first use. The JSON
   * file's own name is claimed then, so no module can take it.
   *
   * @private
   * @param {string} kind - The plural module type
   * @param {DirectoryObject} directory - The directory
   * @returns {Array<object>} The entries gathered for it
   */
  #entriesFor = (kind, directory) => {
    if(!this.#pending.has(directory.path)) {
      this.#pending.set(directory.path, {directory, kind, entries: []})
      this.#claim(directory, Type.FILES[kind], "file", Type.FILES[kind])
    }

    return this.#pending.get(directory.path).entries
  }

  /**
   * Records a name as taken in a directory, unless something already holds
   * it (compared without case).
   *
   * @private
   * @param {DirectoryObject} directory - The directory
   * @param {string} name - The directory or file name
   * @param {"directory"|"file"} as - What the name is taken as
   * @param {string} owner - The module taking it, for diagnostics
   * @param {{definition?: object, script?: string}} [held] - For a module's
   *   `.lua`, the module's definition and the script written to the file
   * @returns {{as: string, name: string, owner: string, definition?: object, script?: string}|undefined}
   *   The earlier claim, if any
   */
  #claim = (directory, name, as, owner, held = {}) => {
    if(!this.#claims.has(directory.path))
      this.#claims.set(directory.path, new Map())

    const claims = this.#claims.get(directory.path)
    const key = name.toLowerCase()
    const prior = claims.get(key)

    if(!prior)
      claims.set(key, {as, name, owner, ...held})

    return prior
  }

  /**
   * The name an entry takes in its JSON list and on disk. A name the list
   * already holds, or one whose file (or, for a folder, directory) the
   * directory already holds, gets the next free `-N` suffix. The entry keeps
   * the module's own name as its `displayName`. A nameless entry keeps its
   * empty name.
   *
   * Filesystems may ignore case, so the check is made without it, as the
   * claims are.
   *
   * @private
   * @param {Set<string>} listed - Names already taken in this list
   * @param {DirectoryObject} directory - The directory holding the JSON file
   * @param {string} name - The module's own name
   * @param {boolean} isFolder - Whether the module is a folder
   * @returns {string} The name the entry takes in the list
   */
  #listName = (listed, directory, name, isFolder) => {
    if(!name)
      return name

    const taken = candidate => {
      const file = Lua.fileName(candidate)
      const keys = file ? [`${file}.lua`] : []

      if(isFolder && FileSystem.sanitize(candidate) === candidate)
        keys.push(candidate)

      return keys.some(key => this.#isTaken(directory, key))
    }

    let candidate = name

    for(let n = 2; listed.has(candidate) || taken(candidate); n++)
      candidate = `${name}-${n}`

    listed.add(candidate)

    return candidate
  }

  /**
   * Whether a name is already claimed in a directory, without case.
   *
   * @private
   * @param {DirectoryObject} directory - The directory
   * @param {string} name - The file or directory name
   * @returns {boolean} True when something in the directory holds the name
   */
  #isTaken = (directory, name) =>
    this.#claims.get(directory.path)?.has(name.toLowerCase()) ?? false

  /**
   * Gives a definition its list name. When that differs from the module's own
   * name, the module's name moves to `displayName`, which the build reads back.
   *
   * @private
   * @param {object} definition - The JSON definition, named as the module is
   * @param {string} name - The name the entry takes in its list
   * @returns {object} The definition under its list name
   */
  #named = (definition, name) => {
    if(name === definition.name)
      return definition

    const {name: _name, ...rest} = definition

    return {name: name, displayName: definition.name, ...rest}
  }

  /**
   * Whether a folder gets a subdirectory named after it. That takes a name the
   * filesystem keeps exactly as written, not already taken by a file or a
   * folder in this directory. Otherwise the folder stays in the JSON, with its
   * children inline.
   *
   * @private
   * @param {DirectoryObject} directory - The parent directory
   * @param {string} name - The name the folder takes in its list
   * @returns {"new"|false} "new" when the folder gets a directory of its own
   */
  #directoryFor = (directory, name) => {
    if(!name || FileSystem.sanitize(name) !== name)
      return false

    return this.#claim(directory, name, "directory", name) ? false : "new"
  }

  /**
   * A directory carries a folder's contents but not its own settings, so the
   * folder gets an entry in the parent's JSON beside its directory: its
   * settings there, its script in the parent's `.lua`. The entry sits where
   * the folder sits in the XML, and the build merges the two back into one
   * group.
   *
   * @private
   * @param {string} single - The singular module type
   * @param {string} kind - The plural module type
   * @param {object} node - The parsed folder node
   * @param {DirectoryObject} directory - The parent directory
   * @returns {Promise<object>} The declaration, in the parent's order
   */
  #declareFolder = async(single, kind, node, directory, name) => {
    const script = field(node, "script")
    const declaration = this.#named({
      ...this.#reverseDefinition(single, fields(node)),
      isFolder: "yes",
    }, name)

    await this.#writeScript(kind, declaration, script, directory)

    return declaration
  }

  /**
   * Writes the JSON file for every directory that gathered entries.
   *
   * @private
   * @returns {Promise<void>}
   */
  #writePending = async() => {
    for(const {directory, kind, entries} of this.#pending.values()) {
      if(entries.length === 0)
        continue

      await directory.assureExists({recursive: true})

      const jsonFile = directory.getFile(Type.FILES[kind])
      await jsonFile.write(`${JSON.stringify(entries, null, 2)}\n`)
      glog.success(
        c`Wrote {${kind}}${jsonFile.relativeTo(this.#projectDirectory)}{/} `+
        `(${entries.length} item${entries.length == 1 ? "" : "s"})`
      )
    }

    this.#pending.clear()
  }

  /**
   * Builds the JSON definition for a module node and writes its `.lua` into
   * the directory. Modules nested under a leaf (a trigger chain, offset timers)
   * become its `children`, folders among them included, with their scripts
   * beside the same JSON file — muddler's layout for nested children.
   *
   * @private
   * @param {string} single - The singular module type
   * @param {string} kind - The plural module type
   * @param {object} node - The parsed module node
   * @param {boolean} isFolder - Whether the node is a group element
   * @param {DirectoryObject} directory - The directory holding the JSON file
   * @returns {Promise<object>} The JSON definition
   */
  #writeDefinition = async(single, kind, node, isFolder, directory, name) => {
    // A folder keeps its own settings (a trigger group's patterns, an alias
    // group's regex, …) just as a leaf does.
    const definition = this.#named({
      ...this.#reverseDefinition(single, fields(node)),
      isFolder: isFolder ? "yes" : "no",
    }, name)
    const script = field(node, "script")

    await this.#writeScript(kind, definition, script, directory)

    const children = this.#childrenOf(node, single)

    if(children.length > 0) {
      definition.children = []
      const listed = new Set()

      for(const child of children) {
        const childName = this.#listName(
          listed, directory, field(child.node, "name"), child.isFolder
        )

        definition.children.push(await this.#writeDefinition(
          single, kind, child.node, child.isFolder, directory, childName
        ))
      }
    }

    return definition
  }

  /**
   * Gives a module its sibling `.lua`, or keeps the script inline in its JSON
   * entry when the name has no filename. A taken filename is not expected
   * here, as `#listName` has already suffixed the name.
   *
   * @private
   * @param {string} kind - The plural module type
   * @param {object} definition - The module's JSON definition
   * @param {string} script - The module's script
   * @param {DirectoryObject} directory - The directory holding the JSON file
   * @returns {Promise<void>}
   */
  #writeScript = async(kind, definition, script, directory) => {
    const base = Lua.fileName(definition.name)
    const fileName = base && `${base}.lua`
    const prior = fileName
      && this.#claim(directory, fileName, "file", definition.name, {definition, script})

    if(fileName && !prior) {
      // Always lay down a sibling .lua so every JSON entry has the file muddy
      // reloads by name — an empty script becomes an empty stub, matching what
      // `muddy --add` creates, so the project rebuilds without warnings. Only
      // announce the ones that actually carry content to keep output quiet.
      await directory.assureExists({recursive: true})

      const luaFile = directory.getFile(fileName)
      await luaFile.write(script)

      if(script)
        glog.success(c`Wrote {${kind}}${luaFile.relativeTo(this.#projectDirectory)}{/}`)

      return
    }

    // muddy and muddler only read the .lua for an entry with no inline script.
    if(script) {
      definition.script = script

      return
    }

    // With no script of its own, this module would read the file's owner's
    // script on rebuild. Move that script inline and give this one the file,
    // emptied, so both keep their own.
    if(prior?.definition) {
      if(prior.script) {
        prior.definition.script = prior.script
        prior.script = ""
        await directory.getFile(fileName).write("")
      }

      return
    }

    if(prior) {
      glog.warn(
        `'${definition.name}' shares ${fileName} with '${prior.owner}' and `+
        `has no script of its own; a rebuild will give it whatever is there.`
      )
    }
  }

  /**
   * Builds a muddler-friendly JSON definition from a parsed leaf module node,
   * reversing the field translation each module type applies when building.
   *
   * The `script` is deliberately omitted — it lives in a sibling `.lua` file
   * that muddy reloads by name.
   *
   * @private
   * @param {string} single - The singular module type
   * @param {object} node - The parsed leaf module node
   * @returns {object} The JSON definition
   */
  #reverseDefinition = (single, node) => {
    const definition = {
      name: text(node.name),
      isActive: attr(node, "isActive") ?? "yes",
      isFolder: "no",
    }

    switch(single) {
      case "script": {
        const handlers = listOf(node.eventHandlerList, "string")

        if(handlers.length > 0)
          definition.eventHandlerList = handlers

        break
      }

      case "alias": {
        definition.regex = text(node.regex)
        definition.command = text(node.command)

        break
      }

      case "timer": {
        definition.command = text(node.command)
        definition.time = text(node.time) || "00:00:00.000"

        if(attr(node, "isOffsetTimer") === "yes")
          definition.isOffsetTimer = "yes"

        break
      }

      case "key": {
        const command = text(node.command)

        if(command)
          definition.command = command

        definition.keys = this.#reverseKeys(
          parseInt(text(node.keyCode), 10),
          parseInt(text(node.keyModifier), 10),
          definition.name
        )

        break
      }

      case "trigger":
        this.#reverseTrigger(node, definition)

        break
    }

    return definition
  }

  /**
   * Reverses a parsed Trigger node into muddler-friendly fields, populating the
   * supplied definition in place.
   *
   * @private
   * @param {object} node - The parsed Trigger node
   * @param {object} definition - The definition to populate
   * @returns {void}
   */
  #reverseTrigger = (node, definition) => {
    const codes = listOf(node.regexCodeList, "string")
    const props = listOf(node.regexCodePropertyList, "integer")

    definition.patterns = codes.map((pattern, i) => ({
      pattern,
      type: PATTERN_TYPE_NAMES[parseInt(props[i], 10)] ?? "substring",
    }))

    const command = text(node.mCommand)

    if(command)
      definition.command = command

    if(attr(node, "isMultiline") === "yes") {
      definition.multiline = "yes"

      const delta = text(node.conditonLineDelta)

      if(delta && delta !== "0")
        definition.multilineDelta = delta
    }

    if(attr(node, "isPerlSlashGOption") === "yes")
      definition.matchall = "yes"

    if(attr(node, "isFilterTrigger") === "yes")
      definition.filter = "yes"

    const fireLength = text(node.mStayOpen)

    if(fireLength && fireLength !== "0")
      definition.fireLength = fireLength

    if(attr(node, "isColorizerTrigger") === "yes") {
      definition.highlight = "yes"
      definition.highlightFG = text(node.mFgColor)
      definition.highlightBG = text(node.mBgColor)
    }

    // The build turns any soundFile into isSoundTrigger="yes", so a disabled
    // sound only survives the round trip by leaving it out.
    const soundFile = text(node.mSoundFile)

    if(attr(node, "isSoundTrigger") === "yes" && soundFile)
      definition.soundFile = soundFile
  }

  /**
   * Reconstructs a key chord string (e.g. "Ctrl+Shift+R") from a Qt key code
   * and modifier bitmask — the inverse of Key.js's chord parser.
   *
   * @private
   * @param {number} keyCode - The Qt key code
   * @param {number} keyModifier - The Qt modifier bitmask
   * @param {string} ownerName - Name of the owning Key, for diagnostics
   * @returns {string} The chord string, or "" when there is no bound key
   */
  #reverseKeys = (keyCode, keyModifier, ownerName) => {
    if(!keyCode || keyCode === KEY_UNKNOWN)
      return ""

    const name = KEY_CODE_NAMES.get(keyCode)

    if(!name) {
      glog.warn(
        `Key '${ownerName}' is bound to key code 0x${keyCode.toString(16)}, `+
        `which has no name muddy knows — its chord was left empty.`
      )

      return ""
    }

    const modifiers = KEY_MODIFIER_NAMES
      .filter(([bit]) => (keyModifier & bit) !== 0)
      .map(([, label]) => label)

    return [...modifiers, name].join("+")
  }

  /**
   * Copies everything in the archive that is not package machinery (the XML,
   * config.lua, and the `.mudlet/` directory) into `src/resources/`, preserving
   * subdirectory structure so it round-trips through a rebuild.
   *
   * @private
   * @param {object} ctx - The context object (with `xmlFile` and `srcDirectory`)
   * @returns {Promise<object>} The context object
   */
  #reconstructResources = async ctx => {
    // A module .xml bundles nothing beside itself.
    if(ctx.moduleXml)
      return ctx

    const {xmlFile, srcDirectory} = ctx
    const found = await this.#temp.glob("**/*")

    // The package XML lives at the archive root, so exclude it by relative path,
    // not basename — otherwise a resource in a subdirectory sharing that
    // filename (e.g. vendor/<Package>.xml) would be wrongly dropped.
    const xmlRelative = xmlFile.relativeTo(this.#temp)
    const resources = found.files.filter(file => {
      const relative = file.relativeTo(this.#temp)

      return relative !== xmlRelative
        && relative !== "config.lua"
        && !relative.startsWith(".mudlet/")
    })

    if(resources.length === 0)
      return ctx

    const resourcesDirectory = srcDirectory.getDirectory("resources")

    glog.info(c`Restoring ${resources.length} resource file(s)`)

    for(const file of resources) {
      const relative = file.relativeTo(this.#temp)
      const destination = resourcesDirectory.getFile(relative)
      await destination.parent.assureExists({recursive: true})
      await file.copy(destination.path)
      glog.success(c`Wrote {other}${destination.relativeTo(this.#projectDirectory)}{/}`)
    }

    return ctx
  }

  /**
   * Reconstructs the project `mfile` from the archive's config.lua, mapping each
   * carried field back to its mfile home via {@link Mfile.CONFIG_TO_MFILE}.
   *
   * The build collapses both `mfile.description` and (when that is empty) the
   * project README into a single `description` in config.lua, so the source is
   * unrecoverable from the package. By default the description is restored
   * verbatim into mfile (no guessing). With `readme`, the caller declares it is
   * really docs: it is written to README.md and left out of mfile, so the next
   * build re-sources it from there.
   *
   * @private
   * @param {object} ctx - The context object (with `configData`)
   * @returns {Promise<object>} The context object
   */
  #reconstructMetadata = async ctx => {
    const {configData} = ctx
    const config = this.#parseConfig(configData)
    const mfile = {}
    const toReadme = this.#options.readme && Boolean(config.description)

    // The name was resolved earlier: from config.lua when it has one, and from
    // the module file name when a supplied metadata file leaves it out.
    mfile.package = ctx.packageName

    // Restore each carried field to its mfile home, verbatim. When --readme was
    // requested, the description is diverted to README.md (below) instead.
    for(const [configKey, mfileField] of Mfile.CONFIG_TO_MFILE) {
      if(configKey === "mpackage")
        continue

      if(toReadme && configKey === "description")
        continue

      if(config[configKey] !== undefined && config[configKey] !== "")
        mfile[mfileField] = config[configKey]
    }

    mfile.outputFile = true

    const mfileObject = this.#projectDirectory.getFile("mfile")
    await mfileObject.write(`${JSON.stringify(mfile, null, 2)}\n`)
    glog.success(c`Wrote {other}${mfileObject.relativeTo(this.#projectDirectory)}{/}`)

    if(toReadme) {
      const description = config.description
      const content = description.endsWith("\n") ? description : `${description}\n`
      const readmeFile = this.#projectDirectory.getFile("README.md")
      await readmeFile.write(content)
      glog.success(c`Wrote {other}${readmeFile.relativeTo(this.#projectDirectory)}{/}`)
    }

    return ctx
  }

  /**
   * Emits a ready-to-use `<package>.MuddyHelper.lua` watcher script beside the
   * mfile, from the shipped template. Dropping it into Mudlet hot-reloads this
   * package on every rebuild — no hand-written helper required.
   *
   * @private
   * @param {object} ctx - The context object (with `packageName`)
   * @returns {Promise<object>} The context object
   */
  #emitHelper = async ctx => {
    const {packageName} = ctx

    await Helper.emit(this.#projectDirectory, packageName, glog)

    return ctx
  }

  /**
   * Parses a config.lua file of `key = value` string assignments into a plain
   * object. Mudlet runs the file as Lua and reads the globals, so any Lua
   * string literal counts: a long bracket at any level (`[[…]]`, `[=[…]=]`, …,
   * which is what muddy, muddler and Mudlet write; the level captured in
   * group 2 is matched by the backreference in the closing delimiter), or a
   * single- or double-quoted string with its escapes decoded.
   *
   * @private
   * @param {string} content - The config.lua content
   * @returns {Record<string, string>} The parsed key/value pairs
   */
  #parseConfig = content => {
    const config = {}

    // Scanned left to right, consuming comments and strings whole, the way
    // Lua reads them: a `--` inside a string is text, and an assignment
    // inside a comment doesn't count. Alternatives, in order: long comment,
    // line comment, assignment (long-bracket or quoted value), and any other
    // long-bracket or quoted string, which is skipped.
    const pattern = new RegExp([
      String.raw`--\[(=*)\[[\s\S]*?\]\1\]`,
      String.raw`--[^\n]*`,
      String.raw`(\w+)\s*=\s*(?:\[(=*)\[([\s\S]*?)\]\3\]|(["'])((?:\\[\s\S]|(?!\5)[^\\\n])*)\5)`,
      String.raw`\[(=*)\[[\s\S]*?\]\7\]`,
      String.raw`(["'])(?:\\[\s\S]|(?!\8)[^\\\n])*\8`,
    ].join("|"), "g")

    let match
    while((match = pattern.exec(content)) !== null) {
      const [, , key, , long, quote, quoted] = match

      if(key)
        config[key] = quote ? decodeLuaEscapes(quoted) : long
    }

    return config
  }

  /**
   * Announces successful completion and yields the populated project directory
   * as the pipeline's final value.
   *
   * @private
   * @returns {DirectoryObject} The populated project directory
   */
  #announceCompletion = () => {
    glog.success(c`Unpacked into {<B}${this.#projectDirectory.path}{B>}`)

    return this.#projectDirectory
  }

  /**
   * Removes the temporary extraction directory. Runs as the pipeline's `done`
   * finalizer, so it fires even when an earlier step throws.
   *
   * @private
   * @param {unknown} ctx - The final context (or the caught error on failure)
   * @returns {Promise<unknown>} The context, passed through unchanged
   */
  #cleanUp = async ctx => {
    await Disk.deleteRecursive(this.#temp, true)

    return ctx
  }
}
