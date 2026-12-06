(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PremiereMcpWorkspace = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CONFIG_FILE = "workspace-access.json";

  function workspaceError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function parseAbsolutePath(value, label) {
    if (typeof value !== "string" || !value.trim() || value.length > 4096 || value.indexOf("\0") !== -1) {
      throw workspaceError("UXP_INVALID_ARGUMENT", label + " must be a non-empty absolute path of at most 4096 characters");
    }
    // Trimming is only valid for the blank-value check above. Leading and
    // trailing spaces are legal POSIX filename characters and must survive
    // normalization unchanged.
    const original = value;
    const windowsInput = /^[A-Za-z]:[\\/]/.test(original) || /^\\\\/.test(original) || /^\/\/[^/]+\/[^/]+/.test(original);
    const slashed = windowsInput ? original.replace(/\\/g, "/") : original;
    const drive = /^([A-Za-z]):\/(.*)$/.exec(slashed);
    const unc = windowsInput && /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(slashed);
    const posix = !drive && !unc && slashed.charAt(0) === "/";
    if (!drive && !unc && !posix) {
      throw workspaceError("UXP_INVALID_ARGUMENT", label + " must be absolute");
    }
    const prefix = drive ? drive[1].toUpperCase() + ":" : unc ? "//" + unc[1] + "/" + unc[2] : "";
    const remainder = drive ? drive[2] : unc ? (unc[3] || "") : slashed.slice(1);
    const parts = [];
    for (const part of remainder.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) throw workspaceError("UXP_PATH_OUTSIDE_WORKSPACE", label + " escapes its filesystem root");
        parts.pop();
        continue;
      }
      if ((drive || unc) && (/[. ]$/.test(part) || part.indexOf(":") !== -1 || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))) {
        throw workspaceError("UXP_INVALID_ARGUMENT", label + " contains a Windows-ambiguous path segment");
      }
      parts.push(part);
    }
    const normalized = prefix + "/" + parts.join("/");
    return {
      normalized: normalized,
      comparison: (drive || unc ? normalized.toLowerCase() : normalized),
      kind: drive ? "windows" : unc ? "unc" : "posix",
      depth: parts.length
    };
  }

  function isContained(rootPath, candidatePath, allowRoot) {
    const root = parseAbsolutePath(rootPath, "workspace root");
    const candidate = parseAbsolutePath(candidatePath, "path");
    if (root.kind !== candidate.kind) return false;
    if (candidate.comparison === root.comparison) return !!allowRoot;
    const prefix = root.comparison.endsWith("/") ? root.comparison : root.comparison + "/";
    return candidate.comparison.indexOf(prefix) === 0;
  }

  function isUnicodeAliasCandidate(rootPath, candidatePath, allowRoot) {
    const root = parseAbsolutePath(rootPath, "workspace root");
    const candidate = parseAbsolutePath(candidatePath, "path");
    if (root.kind !== candidate.kind || typeof root.comparison.normalize !== "function") return false;
    const rootKey = root.comparison.normalize("NFC"), candidateKey = candidate.comparison.normalize("NFC");
    const prefix = rootKey.endsWith("/") ? rootKey : rootKey + "/";
    return candidateKey === rootKey ? !!allowRoot : candidateKey.indexOf(prefix) === 0;
  }

  const MAX_NEW_ENTRY_NAME_LENGTH = 255;
  const MAX_PARENT_ENUMERATION = 10000;

  // Validates the final segment of a not-yet-existing write target by name.
  // The rules are the union of Windows and POSIX restrictions so a name that
  // is accepted here means the same file on every supported host.
  function validateNewEntryName(name, options) {
    const label = options && options.label || "path";
    const requiredExtension = options && options.requiredExtension;
    if (typeof name !== "string" || !name) {
      throw workspaceError("UXP_INVALID_ARGUMENT", label + " must end in a file name");
    }
    if (name.length > MAX_NEW_ENTRY_NAME_LENGTH) {
      throw workspaceError("UXP_INVALID_ARGUMENT", label + " file name must be at most " + MAX_NEW_ENTRY_NAME_LENGTH + " characters");
    }
    if (name === "." || name === "..") {
      throw workspaceError("UXP_INVALID_ARGUMENT", label + " file name cannot be '.' or '..'");
    }
    if (/[\u0000-\u001f\u007f/\\:*?"<>|]/.test(name)) {
      throw workspaceError("UXP_INVALID_ARGUMENT", label + " file name contains a reserved or control character");
    }
    if (/[. ]$/.test(name)) {
      throw workspaceError("UXP_INVALID_ARGUMENT", label + " file name cannot end with a dot or space");
    }
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(name)) {
      throw workspaceError("UXP_INVALID_ARGUMENT", label + " file name is a reserved device name");
    }
    if (requiredExtension) {
      const extension = String(requiredExtension).toLowerCase();
      if (name.length <= extension.length || name.toLowerCase().slice(-extension.length) !== extension) {
        throw workspaceError("UXP_INVALID_ARGUMENT", label + " must name a " + extension + " file");
      }
    }
    return name;
  }

  function rawLastSegment(value) {
    if (typeof value !== "string") return "";
    const windowsInput = /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value) || /^\/\/[^/]+\/[^/]+/.test(value);
    const parts = value.split(windowsInput ? /[\\/]/ : /\//);
    return parts[parts.length - 1];
  }

  function isNotFoundError(error) {
    const code = error && error.code;
    return code === "ENOENT" || code === "NotFoundError" || !!(error && error.name === "NotFoundError");
  }

  // An error carrying its own code or a specific DOMException-style name is a
  // typed answer (permission, unsupported, busy...) and never proves absence.
  function isTypedError(error) {
    if (!error || typeof error !== "object") return true;
    if (error.code !== undefined && error.code !== null && error.code !== "") return true;
    return typeof error.name === "string" && error.name !== "" && error.name !== "Error";
  }

  function entryNameKey(name) {
    const value = String(name);
    return (typeof value.normalize === "function" ? value.normalize("NFC") : value).toLowerCase();
  }

  function validateLoopbackBridgeUrl(value) {
    let url;
    try { url = new URL(value); } catch (_) {
      throw workspaceError("UXP_INVALID_BRIDGE_URL", "Bridge URL is invalid");
    }
    if (url.protocol !== "ws:" || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") ||
      url.pathname !== "/uxp" || url.username || url.password || url.hash) {
      throw workspaceError("UXP_INVALID_BRIDGE_URL", "Bridge URL must be ws://127.0.0.1:<port>/uxp or ws://localhost:<port>/uxp");
    }
    url.search = "";
    return url;
  }

  function nativePathOf(fs, entry) {
    if (entry && typeof entry.nativePath === "string" && entry.nativePath) return entry.nativePath;
    if (entry && fs && typeof fs.getNativePath === "function") return fs.getNativePath(entry);
    return "";
  }

  function toFileUrl(nativePath) {
    const parsed = parseAbsolutePath(nativePath, "path");
    const encoded = parsed.normalized.split("/").map((part, index) => parsed.kind === "windows" && index === 0 ? part : encodeURIComponent(part)).join("/");
    if (parsed.kind === "windows") return "file:/" + encoded;
    return "file:" + encoded;
  }

  function createCanonicalPathResolver(deps) {
    const fs = deps && deps.fs;
    if (!fs || typeof fs.getEntryWithUrl !== "function") return undefined;
    return async function resolveCanonicalPath(value, options) {
      const label = options && options.label || "path";
      const kind = options && options.kind || "file";
      let entry;
      try {
        entry = await fs.getEntryWithUrl(toFileUrl(value));
      } catch (error) {
        if (error && /^UXP_[A-Z0-9_]+$/.test(error.code || "")) throw error;
        throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", "This UXP host could not resolve " + label + " to a canonical filesystem path");
      }
      const native = nativePathOf(fs, entry);
      if (!native) {
        throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", "This UXP host could not resolve " + label + " to a canonical filesystem path");
      }
      if (kind === "directory" && entry && entry.isFile) {
        throw workspaceError("UXP_INVALID_ARGUMENT", label + " must be a directory");
      }
      if (kind === "file" && entry && entry.isFolder) {
        throw workspaceError("UXP_INVALID_ARGUMENT", label + " must be a file");
      }
      return parseAbsolutePath(native, label).normalized;
    };
  }

  function createWorkspaceBroker(deps) {
    const fs = deps && deps.fs;
    const resolveCanonicalPath = deps && deps.resolveCanonicalPath;
    let rootEntry = null;
    let persistentToken = null;
    let initialized = false;

    function nativePathFor(entry) {
      return nativePathOf(fs, entry);
    }

    async function dataFolder() {
      if (!fs || typeof fs.getDataFolder !== "function") {
        throw workspaceError("UXP_WORKSPACE_UNAVAILABLE", "UXP persistent storage is unavailable");
      }
      return fs.getDataFolder();
    }

    async function readConfiguration() {
      try {
        const folder = await dataFolder();
        const file = await folder.getEntry(CONFIG_FILE);
        const parsed = JSON.parse(await file.read());
        if (!parsed || parsed.schemaVersion !== 1 || typeof parsed.persistentToken !== "string") return null;
        return parsed;
      } catch (_) {
        return null;
      }
    }

    async function writeConfiguration(token) {
      const folder = await dataFolder();
      const file = await folder.createFile(CONFIG_FILE, { overwrite: true });
      await file.write(JSON.stringify({ schemaVersion: 1, persistentToken: token }));
    }

    async function deleteConfiguration() {
      try {
        const folder = await dataFolder();
        const file = await folder.getEntry(CONFIG_FILE);
        if (file && typeof file.delete === "function") await file.delete();
      } catch (_) {}
    }

    async function initialize() {
      if (initialized) return status();
      initialized = true;
      const stored = await readConfiguration();
      if (!stored || !fs || typeof fs.getEntryForPersistentToken !== "function") return status();
      try {
        const entry = await fs.getEntryForPersistentToken(stored.persistentToken);
        if (entry && entry.isFolder && nativePathFor(entry)) {
          rootEntry = entry;
          persistentToken = stored.persistentToken;
        }
      } catch (_) {
        await deleteConfiguration();
      }
      return status();
    }

    async function requestRoot() {
      if (!fs || typeof fs.getFolder !== "function" || typeof fs.createPersistentToken !== "function") {
        throw workspaceError("UXP_WORKSPACE_UNAVAILABLE", "This UXP runtime cannot request persistent folder access");
      }
      const entry = await fs.getFolder();
      const nativePath = nativePathFor(entry);
      if (!entry || !entry.isFolder || !nativePath) {
        throw workspaceError("UXP_WORKSPACE_NOT_SELECTED", "No workspace folder was selected");
      }
      if (parseAbsolutePath(nativePath, "workspace root").depth < 1) {
        throw workspaceError("UXP_WORKSPACE_TOO_BROAD", "Choose a project subfolder instead of a filesystem or share root");
      }
      const token = await fs.createPersistentToken(entry);
      if (typeof token !== "string" || !token) {
        throw workspaceError("UXP_WORKSPACE_UNAVAILABLE", "Premiere did not return a persistent workspace token");
      }
      await writeConfiguration(token);
      rootEntry = entry;
      persistentToken = token;
      initialized = true;
      return status();
    }

    async function revoke() {
      rootEntry = null;
      persistentToken = null;
      initialized = true;
      await deleteConfiguration();
      return status();
    }

    function canWalkGrantedFolder() {
      return !!(rootEntry && typeof rootEntry.getEntry === "function");
    }

    function status() {
      return {
        configured: !!rootEntry,
        accessMode: "request",
        rootName: rootEntry && typeof rootEntry.name === "string" ? rootEntry.name : null,
        persistent: !!persistentToken,
        pathDisclosure: "redacted",
        canonicalPathValidation: typeof resolveCanonicalPath === "function" || canWalkGrantedFolder() ? "available" : "unavailable"
      };
    }

    function relativeSegments(rootPath, candidatePath, label) {
      const root = parseAbsolutePath(rootPath, "workspace root");
      const candidate = parseAbsolutePath(candidatePath, label);
      if (candidate.comparison === root.comparison) return [];
      const prefix = root.comparison.endsWith("/") ? root.comparison : root.comparison + "/";
      if (candidate.comparison.indexOf(prefix) !== 0) {
        throw workspaceError("UXP_PATH_OUTSIDE_WORKSPACE", label + " must stay inside the approved workspace folder");
      }
      return candidate.normalized.slice(root.normalized.length).replace(/^\//, "").split("/").filter(Boolean);
    }

    async function resolveThroughGrantedFolder(candidatePath, options) {
      const label = options && options.label || "path";
      if (!canWalkGrantedFolder()) {
        throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", "Canonical path validation is not implemented in this build; use the CEP fallback for path-based workflows");
      }
      const rootPath = nativePathFor(rootEntry);
      const segments = relativeSegments(rootPath, candidatePath, label);
      let entry = rootEntry;
      for (let index = 0; index < segments.length; index += 1) {
        if (!entry || typeof entry.getEntry !== "function") {
          throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", "Canonical path validation is not implemented in this build; use the CEP fallback for path-based workflows");
        }
        try {
          entry = await entry.getEntry(segments[index]);
        } catch (error) {
          if (error && /^UXP_[A-Z0-9_]+$/.test(error.code || "")) throw error;
          throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", "This UXP host could not resolve " + label + " to a canonical filesystem path");
        }
      }
      const native = nativePathFor(entry);
      if (!native) {
        throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", "This UXP host could not resolve " + label + " to a canonical filesystem path");
      }
      return parseAbsolutePath(native, label).normalized;
    }

    async function assertPathAllowed(value, options) {
      const label = options && options.label || "path";
      const kind = options && options.kind || "file";
      const rootPath = nativePathFor(rootEntry);
      if (!rootEntry || !rootPath) {
        throw workspaceError("UXP_WORKSPACE_REQUIRED", "Choose an approved workspace folder in the MCP for Adobe Premiere Pro panel before using " + label);
      }
      const candidate = parseAbsolutePath(value, label);
      const lexicallyContained = isContained(rootPath, candidate.normalized, kind === "directory");
      if (!lexicallyContained && !isUnicodeAliasCandidate(rootPath, candidate.normalized, kind === "directory")) {
        throw workspaceError("UXP_PATH_OUTSIDE_WORKSPACE", label + " must stay inside the approved workspace folder");
      }
      // Unicode equivalence is only a preliminary check. Distinct filesystems
      // can store both spellings, so the final canonical containment stays exact.
      const canonicalResolver = typeof resolveCanonicalPath === "function" ? resolveCanonicalPath
        : !lexicallyContained || !canWalkGrantedFolder() ? createCanonicalPathResolver({ fs }) : undefined;
      if (!lexicallyContained && typeof canonicalResolver !== "function") {
        throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", label + " uses a different Unicode spelling from the approved folder. An independent canonical resolver is required; use the selected folder's native spelling until that identity can be checked. Nothing was changed.");
      }
      // Lexical containment cannot detect symlink, junction, or reparse-point
      // escapes. Prefer an embedder-supplied resolver; otherwise walk from the
      // granted folder Entry so nativePath reflects the host's resolved target.
      let canonicalRootValue, canonicalCandidateValue;
      try {
        if (typeof canonicalResolver === "function") {
          canonicalRootValue = await canonicalResolver(rootPath, { label: "workspace root", kind: "directory" });
          canonicalCandidateValue = await canonicalResolver(candidate.normalized, { label, kind });
        } else {
          canonicalRootValue = await resolveThroughGrantedFolder(rootPath, { label: "workspace root", kind: "directory" });
          canonicalCandidateValue = await resolveThroughGrantedFolder(candidate.normalized, { label, kind });
        }
      } catch (error) {
        if (error && /^UXP_[A-Z0-9_]+$/.test(error.code || "")) throw error;
        throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", "This UXP host could not resolve " + label + " to a canonical filesystem path");
      }
      const canonicalRoot = parseAbsolutePath(canonicalRootValue, "workspace root");
      const canonicalCandidate = parseAbsolutePath(canonicalCandidateValue, label);
      if (!isContained(canonicalRoot.normalized, canonicalCandidate.normalized, kind === "directory")) {
        throw workspaceError("UXP_PATH_OUTSIDE_WORKSPACE", label + " resolves outside the approved workspace folder");
      }
      return canonicalCandidate.normalized;
    }

    // Write-target mode for new project files (create, Save As, branch copies).
    // Never used for reads. The parent must already exist inside the granted
    // folder; the leaf is either an existing file that passes the full canonical
    // check, or a validated name that the host positively reports as absent.
    // Missing parent folders are never created.
    async function assertWriteTargetAllowed(value, options) {
      const label = options && options.label || "path";
      const requiredExtension = options && options.requiredExtension;
      const rootPath = nativePathFor(rootEntry);
      if (!rootEntry || !rootPath) {
        throw workspaceError("UXP_WORKSPACE_REQUIRED", "Choose an approved workspace folder in the MCP for Adobe Premiere Pro panel before using " + label);
      }
      if (typeof value !== "string" || !value.trim() || value.length > 4096 || value.indexOf("\0") !== -1) {
        throw workspaceError("UXP_INVALID_ARGUMENT", label + " must be a non-empty absolute path of at most 4096 characters");
      }
      const leaf = validateNewEntryName(rawLastSegment(value), { label, requiredExtension });
      const candidate = parseAbsolutePath(value, label);
      const lexicallyContained = isContained(rootPath, candidate.normalized, false);
      if (!lexicallyContained && !isUnicodeAliasCandidate(rootPath, candidate.normalized, false)) {
        throw workspaceError("UXP_PATH_OUTSIDE_WORKSPACE", label + " must stay inside the approved workspace folder");
      }
      const alternateResolver = typeof resolveCanonicalPath === "function" ? resolveCanonicalPath
        : !lexicallyContained || !canWalkGrantedFolder() ? createCanonicalPathResolver({ fs }) : undefined;
      if (!lexicallyContained && typeof alternateResolver !== "function") {
        throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", label + " uses a different Unicode spelling from the approved folder. An independent canonical resolver is required; use the selected folder's native spelling until that identity can be checked. Nothing was changed.");
      }
      if (typeof alternateResolver === "function") {
        // Alternate resolvers cannot prove absence. They support write mode only
        // for a target they fully resolve (an existing file); anything else is
        // refused rather than partially validated.
        let canonicalRootValue, canonicalCandidateValue;
        try {
          canonicalRootValue = await alternateResolver(rootPath, { label: "workspace root", kind: "directory" });
          canonicalCandidateValue = await alternateResolver(candidate.normalized, { label, kind: "file" });
        } catch (error) {
          if (error && /^UXP_[A-Z0-9_]+$/.test(error.code || "") && error.code !== "UXP_CANONICAL_PATH_UNAVAILABLE") throw error;
          throw workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", "This UXP host could not resolve " + label + " to a canonical filesystem path, and this resolver cannot verify a new write target. Nothing was changed.");
        }
        const canonicalRoot = parseAbsolutePath(canonicalRootValue, "workspace root");
        const canonicalCandidate = parseAbsolutePath(canonicalCandidateValue, label);
        if (!isContained(canonicalRoot.normalized, canonicalCandidate.normalized, false)) {
          throw workspaceError("UXP_PATH_OUTSIDE_WORKSPACE", label + " resolves outside the approved workspace folder");
        }
        return { path: canonicalCandidate.normalized, exists: true };
      }

      const unavailable = function () {
        return workspaceError("UXP_CANONICAL_PATH_UNAVAILABLE", "This UXP host could not resolve " + label + " to a canonical filesystem path. Nothing was changed.");
      };
      const canonicalRoot = parseAbsolutePath(await resolveThroughGrantedFolder(rootPath, { label: "workspace root", kind: "directory" }), "workspace root");
      const segments = relativeSegments(rootPath, candidate.normalized, label);
      if (!segments.length || segments[segments.length - 1] !== leaf) throw unavailable();
      let parent = rootEntry;
      for (let index = 0; index < segments.length - 1; index += 1) {
        if (!parent || typeof parent.getEntry !== "function") throw unavailable();
        try {
          parent = await parent.getEntry(segments[index]);
        } catch (error) {
          if (isNotFoundError(error)) {
            throw workspaceError("UXP_TARGET_NOT_FOUND", label + " parent folder does not exist; create it first. Nothing was changed.");
          }
          throw unavailable();
        }
      }
      if (!parent || parent.isFolder !== true || parent.isFile === true || typeof parent.getEntry !== "function") {
        throw workspaceError("UXP_INVALID_ARGUMENT", label + " parent must be an existing folder");
      }
      const parentNative = nativePathFor(parent);
      if (!parentNative) throw unavailable();
      const canonicalParent = parseAbsolutePath(parentNative, label + " parent");
      if (!isContained(canonicalRoot.normalized, canonicalParent.normalized, true)) {
        throw workspaceError("UXP_PATH_OUTSIDE_WORKSPACE", label + " resolves outside the approved workspace folder");
      }

      let existing = null, lookupError = null;
      try {
        existing = await parent.getEntry(leaf);
      } catch (error) {
        lookupError = error || new Error("lookup failed");
      }
      if (!lookupError) {
        if (!existing) throw unavailable();
        if (existing.isFolder === true) throw workspaceError("UXP_INVALID_ARGUMENT", label + " must be a file");
        const native = nativePathFor(existing);
        if (!native) throw unavailable();
        const canonicalLeaf = parseAbsolutePath(native, label);
        if (!isContained(canonicalRoot.normalized, canonicalLeaf.normalized, false)) {
          throw workspaceError("UXP_PATH_OUTSIDE_WORKSPACE", label + " resolves outside the approved workspace folder");
        }
        return { path: canonicalLeaf.normalized, exists: true };
      }
      const notFound = isNotFoundError(lookupError);
      // Permission, unsupported, or other typed failures fail closed. An
      // untyped failure is accepted as absence only when a bounded listing of
      // the parent positively shows no entry with that name (in any case or
      // Unicode composition, which could alias the same file). A typed
      // NotFoundError gets the same listing check whenever the host offers it,
      // because a dangling link or an alias of an existing entry can also
      // report NotFound.
      if (!notFound && (isTypedError(lookupError) || typeof parent.getEntries !== "function")) throw unavailable();
      if (typeof parent.getEntries === "function") {
        let children;
        try { children = await parent.getEntries(); } catch (_) { throw unavailable(); }
        if (!children || typeof children.length !== "number" || children.length > MAX_PARENT_ENUMERATION) throw unavailable();
        const key = entryNameKey(leaf);
        for (let index = 0; index < children.length; index += 1) {
          const child = children[index];
          if (!child || typeof child.name !== "string" || entryNameKey(child.name) === key) throw unavailable();
        }
      }
      return { path: parseAbsolutePath(canonicalParent.normalized + "/" + leaf, label).normalized, exists: false };
    }

    // Whether a file exists inside the approved folder. A plugin with "request" file access
    // cannot open arbitrary file: URLs (getEntryWithUrl fails even for files that exist), so
    // walk from the granted folder Entry. Null means the answer is unavailable here.
    async function fileExists(value) {
      const rootPath = nativePathFor(rootEntry);
      if (!rootEntry || !rootPath || !canWalkGrantedFolder()) return null;
      let segments;
      try {
        segments = relativeSegments(rootPath, value, "path");
      } catch (_) {
        return null;
      }
      if (!segments.length) return false;
      let entry = rootEntry;
      for (let index = 0; index < segments.length; index += 1) {
        if (!entry || typeof entry.getEntry !== "function") return false;
        try {
          entry = await entry.getEntry(segments[index]);
        } catch (_) {
          return false;
        }
      }
      return !!(entry && !entry.isFolder);
    }

    return { initialize, requestRoot, revoke, status, assertPathAllowed, assertWriteTargetAllowed, fileExists };
  }

  return { createWorkspaceBroker, createCanonicalPathResolver, parseAbsolutePath, isContained, validateLoopbackBridgeUrl, validateNewEntryName, workspaceError };
});
