import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const Workspace = require("../../uxp-plugin/workspace.cjs");
const Commands = require("../../uxp-plugin/commands.cjs");
const NextWorkflows = require("../../uxp-plugin/next-workflows.cjs");
const Protocol = require("../../uxp-plugin/protocol.cjs");
const Ledger = require("../../uxp-plugin/operation-ledger.cjs");

type FakeEntry = {
  isFolder: boolean;
  name: string;
  nativePath: string;
  getEntry?: (name: string) => Promise<FakeEntry>;
  getEntries?: () => Promise<FakeEntry[]>;
};

// Mirrors a real UXP host: getEntry on a missing name throws an untyped Error,
// and getEntries lists the folder's children.
function folder(nativePath: string, name: string, children: Record<string, FakeEntry> = {}): FakeEntry & { children: Record<string, FakeEntry> } {
  const entry = {
    isFolder: true, name, nativePath, children,
    getEntry: vi.fn(async (child: string) => {
      if (Object.prototype.hasOwnProperty.call(children, child)) return children[child];
      throw new Error("Could not find an entry of '" + child + "'");
    }),
    getEntries: vi.fn(async () => Object.values(children)),
  };
  return entry;
}

function file(nativePath: string, name: string): FakeEntry {
  return { isFolder: false, name, nativePath };
}

function storage() {
  const values = new Map<string, string>();
  return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
}

async function brokerFor(root: FakeEntry, extra: Record<string, unknown> = {}) {
  const files = new Map<string, string>();
  const dataFolder = {
    getEntry: vi.fn(async (name: string) => {
      if (!files.has(name)) throw new Error("missing");
      return { read: vi.fn(async () => files.get(name)) };
    }),
    createFile: vi.fn(async (name: string) => ({ write: vi.fn(async (value: string) => { files.set(name, value); }) })),
  };
  const fs = {
    getDataFolder: vi.fn(async () => dataFolder),
    getFolder: vi.fn(async () => root),
    createPersistentToken: vi.fn(async () => "token"),
    ...extra,
  };
  const broker = Workspace.createWorkspaceBroker({ fs });
  await broker.requestRoot();
  return broker;
}

function filmTree() {
  const secrets = folder("D:\\Secrets", "Secrets", { "stolen.prproj": file("D:\\Secrets\\stolen.prproj", "stolen.prproj") });
  const linkedDir = folder("D:\\Secrets", "linked");
  const projects = folder("D:\\Projects\\Film\\projects", "projects", {
    "existing.prproj": file("D:\\Projects\\Film\\projects\\existing.prproj", "existing.prproj"),
    "link.prproj": file("D:\\Secrets\\stolen.prproj", "link.prproj"),
  });
  const root = folder("D:\\Projects\\Film", "Film", {
    projects,
    linked: linkedDir,
    "notes.txt": file("D:\\Projects\\Film\\notes.txt", "notes.txt"),
  });
  return { root, projects, secrets, linkedDir };
}

describe("UXP workspace write-target mode", () => {
  it("accepts a new .prproj leaf only after a positive absence listing of an existing contained parent", async () => {
    const { root, projects } = filmTree();
    const broker = await brokerFor(root);
    await expect(broker.assertWriteTargetAllowed("D:\\Projects\\Film\\projects\\new.prproj", { label: "path", requiredExtension: ".prproj" }))
      .resolves.toEqual({ path: "D:/Projects/Film/projects/new.prproj", exists: false });
    expect(projects.getEntries).toHaveBeenCalled();
    await expect(broker.assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
      .resolves.toEqual({ path: "D:/Projects/Film/new.prproj", exists: false });
    // The read-mode check is unchanged: a new file still cannot be resolved there.
    await expect(broker.assertPathAllowed("D:/Projects/Film/projects/new.prproj", { label: "path", kind: "file" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE" });
  });

  it("accepts an explicit not-found code as absence without a listing", async () => {
    const root = folder("D:\\Projects\\Film", "Film");
    root.getEntry = vi.fn(async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); });
    delete root.getEntries;
    const broker = await brokerFor(root);
    await expect(broker.assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
      .resolves.toEqual({ path: "D:/Projects/Film/new.prproj", exists: false });
  });

  it("still runs the bounded listing for a typed not-found code when the host offers it", async () => {
    const notFound = async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); };
    // A dangling link or alias that reports NotFound but appears in the listing.
    const aliased = folder("D:\\Projects\\Film", "Film");
    aliased.getEntry = vi.fn(notFound);
    aliased.getEntries = vi.fn(async () => [file("D:\\Projects\\Film\\NEW.prproj", "NEW.prproj")]);
    await expect((await brokerFor(aliased)).assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE" });
    const unlisted = folder("D:\\Projects\\Film", "Film");
    unlisted.getEntry = vi.fn(notFound);
    unlisted.getEntries = vi.fn(async () => { throw new Error("listing failed"); });
    await expect((await brokerFor(unlisted)).assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE" });
    const clean = folder("D:\\Projects\\Film", "Film", { "other.prproj": file("D:\\Projects\\Film\\other.prproj", "other.prproj") });
    clean.getEntry = vi.fn(notFound);
    await expect((await brokerFor(clean)).assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
      .resolves.toEqual({ path: "D:/Projects/Film/new.prproj", exists: false });
    expect(clean.getEntries).toHaveBeenCalled();
  });

  it("resolves an existing leaf with the full canonical check and reports it as existing", async () => {
    const { root } = filmTree();
    const broker = await brokerFor(root);
    await expect(broker.assertWriteTargetAllowed("D:/Projects/Film/projects/existing.prproj", { requiredExtension: ".prproj" }))
      .resolves.toEqual({ path: "D:/Projects/Film/projects/existing.prproj", exists: true });
  });

  it("refuses an existing leaf that is a symlink or junction out of the folder", async () => {
    const { root } = filmTree();
    const broker = await brokerFor(root);
    await expect(broker.assertWriteTargetAllowed("D:/Projects/Film/projects/link.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_PATH_OUTSIDE_WORKSPACE" });
  });

  it("refuses a parent folder that links out of the approved folder", async () => {
    const { root } = filmTree();
    const broker = await brokerFor(root);
    await expect(broker.assertWriteTargetAllowed("D:/Projects/Film/linked/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_PATH_OUTSIDE_WORKSPACE" });
  });

  it("never creates or accepts a missing or non-folder parent", async () => {
    const { root } = filmTree();
    const broker = await brokerFor(root);
    await expect(broker.assertWriteTargetAllowed("D:/Projects/Film/missing/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE" });
    await expect(broker.assertWriteTargetAllowed("D:/Projects/Film/notes.txt/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_INVALID_ARGUMENT" });
    const typed = folder("D:\\Projects\\Film", "Film");
    typed.getEntry = vi.fn(async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); });
    const typedBroker = await brokerFor(typed);
    await expect(typedBroker.assertWriteTargetAllowed("D:/Projects/Film/missing/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_TARGET_NOT_FOUND" });
  });

  it.each([
    ["D:/Projects/Film/a.prproj:x"],
    ["D:/Projects/Film/CON.prproj"],
    ["D:/Projects/Film/con"],
    ["D:/Projects/Film/LPT9.prproj"],
    ["D:/Projects/Film/x.prproj."],
    ["D:/Projects/Film/x.prproj "],
    ["D:/Projects/Film/.."],
    ["D:/Projects/Film/."],
    ["D:/Projects/Film/projects/"],
    ["D:/Projects/Film/notes.txt"],
    ["D:/Projects/Film/.prproj"],
    ["D:/Projects/Film/a*b.prproj"],
    ["D:/Projects/Film/a\u0001b.prproj"],
    ["D:/Projects/Film/" + "a".repeat(250) + ".prproj"],
    ["/Volumes/Film/a.prproj:x"],
    ["/Volumes/Film/a\\b.prproj"],
  ])("refuses the invalid new file name in %s", async (target) => {
    const root = folder(target.startsWith("/") ? "/Volumes/Film" : "D:\\Projects\\Film", "Film");
    const broker = await brokerFor(root);
    await expect(broker.assertWriteTargetAllowed(target, { label: "path", requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_INVALID_ARGUMENT" });
    expect(root.getEntry).not.toHaveBeenCalled();
  });

  it("validates names independently of any path", () => {
    expect(Workspace.validateNewEntryName("Edit v2.prproj", { requiredExtension: ".prproj" })).toBe("Edit v2.prproj");
    expect(Workspace.validateNewEntryName("CONSOLE.prproj", { requiredExtension: ".prproj" })).toBe("CONSOLE.prproj");
    expect(() => Workspace.validateNewEntryName("nul.tar.prproj", {})).toThrow("reserved device name");
    expect(() => Workspace.validateNewEntryName("", {})).toThrow("file name");
  });

  it("fails closed when the leaf lookup reports a permission or other typed error", async () => {
    for (const failure of [
      Object.assign(new Error("denied"), { code: "EACCES" }),
      Object.assign(new Error("denied"), { name: "NotAllowedError" }),
    ]) {
      const root = folder("D:\\Projects\\Film", "Film");
      root.getEntry = vi.fn(async () => { throw failure; });
      const broker = await brokerFor(root);
      await expect(broker.assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
        .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE" });
      expect(root.getEntries).not.toHaveBeenCalled();
    }
  });

  it("fails closed when an untyped lookup failure cannot be confirmed as absence", async () => {
    // The listing shows a case or composition alias of the requested name.
    const aliased = folder("D:\\Projects\\Film", "Film");
    aliased.getEntry = vi.fn(async () => { throw new Error("lookup failed"); });
    aliased.getEntries = vi.fn(async () => [file("D:\\Projects\\Film\\NEW.prproj", "NEW.prproj")]);
    await expect((await brokerFor(aliased)).assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE" });
    // The listing itself fails.
    const unlisted = folder("D:\\Projects\\Film", "Film");
    unlisted.getEntries = vi.fn(async () => { throw new Error("listing failed"); });
    await expect((await brokerFor(unlisted)).assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE" });
    // The host offers no listing at all.
    const noListing = folder("D:\\Projects\\Film", "Film");
    delete noListing.getEntries;
    await expect((await brokerFor(noListing)).assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE" });
  });

  it("refuses paths outside the folder and a granted-root target", async () => {
    const root = folder("D:\\Projects\\Film", "Film");
    const broker = await brokerFor(root);
    await expect(broker.assertWriteTargetAllowed("D:/Projects/Other/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_PATH_OUTSIDE_WORKSPACE" });
    await expect(broker.assertWriteTargetAllowed("D:/Projects/Film/../Other/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_PATH_OUTSIDE_WORKSPACE" });
    const unconfigured = Workspace.createWorkspaceBroker({ fs: {} });
    await expect(unconfigured.assertWriteTargetAllowed("D:/Projects/Film/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_WORKSPACE_REQUIRED" });
  });

  it("alternate resolvers support only fully resolved targets and keep the Unicode-alias refusal", async () => {
    const root = folder("/Volumes/Caf\u00e9", "Caf\u00e9");
    const broker = await brokerFor(root);
    await expect(broker.assertWriteTargetAllowed("/Volumes/Cafe\u0301/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE", message: expect.stringContaining("Unicode spelling") });

    const existing = new Set(["/Volumes/Film/existing.prproj"]);
    const resolveCanonicalPath = vi.fn(async (value: string) => {
      if (value === "/Volumes/Film" || existing.has(value)) return value;
      throw new Error("not resolvable");
    });
    const withResolver = Workspace.createWorkspaceBroker({
      fs: { getDataFolder: async () => ({ createFile: async () => ({ write: async () => undefined }) }), getFolder: async () => folder("/Volumes/Film", "Film"), createPersistentToken: async () => "t" },
      resolveCanonicalPath,
    });
    await withResolver.requestRoot();
    await expect(withResolver.assertWriteTargetAllowed("/Volumes/Film/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE", message: expect.stringContaining("cannot verify a new write target") });
    await expect(withResolver.assertWriteTargetAllowed("/Volumes/Film/existing.prproj", { requiredExtension: ".prproj" }))
      .resolves.toEqual({ path: "/Volumes/Film/existing.prproj", exists: true });

    // getEntryWithUrl-based resolver (used when the folder cannot be walked).
    const getEntryWithUrl = vi.fn(async (url: string) => {
      if (url === "file:/Volumes/Film") return { isFolder: true, nativePath: "/Volumes/Film" };
      throw new Error("no access");
    });
    const flat = { isFolder: true, name: "Film", nativePath: "/Volumes/Film" };
    const urlBroker = await brokerFor(flat as FakeEntry, { getEntryWithUrl });
    await expect(urlBroker.assertWriteTargetAllowed("/Volumes/Film/new.prproj", { requiredExtension: ".prproj" }))
      .rejects.toMatchObject({ code: "UXP_CANONICAL_PATH_UNAVAILABLE" });
  });
});

describe("project session writes to new paths through the real broker and operation ledger", () => {
  function panel(options: { createFails?: boolean } = {}) {
    const { root, projects } = filmTree();
    const project = {
      guid: "project-1", name: "Edit", path: "D:/Projects/Film/projects/existing.prproj",
      saveAs: vi.fn(async (path: string) => { project.path = path; return true; }),
      getActiveSequence: async () => null,
    };
    const created = { guid: "project-2", name: "New", path: "" };
    const ppro = {
      ProjectUtils: { getProjectViewIds: async () => ["view-1"], getProjectFromViewId: async () => project },
      Project: {
        getActiveProject: vi.fn(async () => project),
        getProject: vi.fn(() => project),
        open: vi.fn(),
        isProject: vi.fn(() => true),
        createProject: vi.fn(async (path: string) => {
          if (options.createFails) throw new Error("host failed mid-write");
          created.path = path;
          return created;
        }),
      },
      Guid: { fromString: (value: string) => value },
    };
    const ledgerStorage = storage();
    return { root, projects, project, ppro, ledgerStorage, async registry() {
      const workspace = await brokerFor(root);
      return Commands.createCommandRegistry({ ppro, Protocol, workspace, storage: ledgerStorage, NextWorkflows });
    } };
  }

  async function recovery(registry: { dispatch: (command: string, args: object) => Promise<unknown> }) {
    return registry.dispatch("operations.recovery.inspect", {}) as Promise<{ recoveryRequired: boolean }>;
  }

  it("creates a project at a new path inside the approved folder", async () => {
    const fixture = panel();
    const registry = await fixture.registry();
    await expect(registry.dispatch("project.sessions.create", {
      path: "D:\\Projects\\Film\\projects\\new.prproj", confirmExternalWrite: true, operationId: "create-1",
    })).resolves.toMatchObject({ action: "created", path: "D:/Projects/Film/projects/new.prproj", outcome: "verified" });
    expect(fixture.ppro.Project.createProject).toHaveBeenCalledWith("D:/Projects/Film/projects/new.prproj");
    await expect(recovery(registry)).resolves.toMatchObject({ recoveryRequired: false });
  });

  it("saves as a new path inside the approved folder", async () => {
    const fixture = panel();
    const registry = await fixture.registry();
    await expect(registry.dispatch("project.sessions.saveAs", {
      path: "D:/Projects/Film/projects/branch.prproj", confirmExternalWrite: true, operationId: "save-as-1",
    })).resolves.toMatchObject({ action: "saved_as", path: "D:/Projects/Film/projects/branch.prproj", outcome: "verified" });
    expect(fixture.project.saveAs).toHaveBeenCalledWith("D:/Projects/Film/projects/branch.prproj");
  });

  it("still requires confirmOverwrite for an existing destination", async () => {
    const fixture = panel();
    const registry = await fixture.registry();
    await expect(registry.dispatch("project.sessions.create", {
      path: "D:/Projects/Film/projects/existing.prproj", confirmExternalWrite: true,
    })).rejects.toMatchObject({ code: "UXP_CONFIRMATION_REQUIRED", message: expect.stringContaining("already exists") });
    expect(fixture.ppro.Project.createProject).not.toHaveBeenCalled();
  });

  it.each([
    ["missing confirmExternalWrite", { path: "D:/Projects/Film/projects/new.prproj" }, "UXP_CONFIRMATION_REQUIRED"],
    ["invalid name", { path: "D:/Projects/Film/projects/CON.prproj", confirmExternalWrite: true }, "UXP_INVALID_ARGUMENT"],
    ["path outside folder", { path: "D:/Secrets/new.prproj", confirmExternalWrite: true }, "UXP_PATH_OUTSIDE_WORKSPACE"],
    ["symlinked leaf", { path: "D:/Projects/Film/projects/link.prproj", confirmExternalWrite: true, confirmOverwrite: true }, "UXP_PATH_OUTSIDE_WORKSPACE"],
  ])("records a %s refusal as not_applied without requiring recovery", async (_name, args, code) => {
    const fixture = panel();
    const registry = await fixture.registry();
    const error = await registry.dispatch("project.sessions.create", { ...args, operationId: "refused-1" }).catch((value: unknown) => value);
    expect(error).toMatchObject({ code, noHostDispatch: true, dispatchEvidence: "panel_pre_dispatch", mutationOutcome: "not_applied" });
    expect(fixture.ppro.Project.createProject).not.toHaveBeenCalled();
    await expect(recovery(registry)).resolves.toMatchObject({ recoveryRequired: false });
    const persisted = JSON.parse(fixture.ledgerStorage.values.get(Ledger.STORAGE_KEY) ?? "{\"records\":[]}");
    expect(persisted.records.some((record: { outcome: string }) => record.outcome === "unknown")).toBe(false);
    // A later write is not blocked.
    await expect(registry.dispatch("project.sessions.create", {
      path: "D:/Projects/Film/projects/new.prproj", confirmExternalWrite: true,
    })).resolves.toMatchObject({ outcome: "verified" });
  });

  it("records a Save As preflight refusal as not_applied", async () => {
    const fixture = panel();
    const registry = await fixture.registry();
    await expect(registry.dispatch("project.sessions.saveAs", { path: "D:/Projects/Film/x.prproj." , confirmExternalWrite: true }))
      .rejects.toMatchObject({ code: "UXP_INVALID_ARGUMENT", noHostDispatch: true });
    expect(fixture.project.saveAs).not.toHaveBeenCalled();
    await expect(recovery(registry)).resolves.toMatchObject({ recoveryRequired: false });
  });

  it("still requires recovery when the failure happens after the first host write", async () => {
    const fixture = panel({ createFails: true });
    const registry = await fixture.registry();
    const error = await registry.dispatch("project.sessions.create", {
      path: "D:/Projects/Film/projects/new.prproj", confirmExternalWrite: true, operationId: "create-fails",
    }).catch((value: unknown) => value);
    expect(error).toMatchObject({ message: "host failed mid-write" });
    expect((error as { noHostDispatch?: boolean }).noHostDispatch).toBeUndefined();
    await expect(recovery(registry)).resolves.toMatchObject({ recoveryRequired: true });
    await expect(registry.dispatch("project.sessions.create", {
      path: "D:/Projects/Film/projects/other.prproj", confirmExternalWrite: true,
    })).rejects.toMatchObject({ code: "UXP_RECOVERY_REQUIRED" });
  });

  it("writes branch copies to new paths and refuses an invalid branch name before any write", async () => {
    const fixture = panel();
    fixture.project.close = vi.fn(async () => true);
    fixture.ppro.Project.open = vi.fn(async (path: string) => { fixture.project.path = path; return fixture.project; });
    const registry = await fixture.registry();
    await expect(registry.dispatch("project.sessions.branchCopies", {
      paths: ["D:/Projects/Film/projects/b1.prproj", "D:/Projects/Film/projects/b2.prproj"], confirmExternalWrite: true,
    })).resolves.toMatchObject({ created: 2, outcome: "verified" });
    fixture.project.saveAs.mockClear();
    await expect(registry.dispatch("project.sessions.branchCopies", {
      paths: ["D:/Projects/Film/projects/b3.prproj", "D:/Projects/Film/projects/AUX.prproj"], confirmExternalWrite: true,
    })).rejects.toMatchObject({ code: "UXP_INVALID_ARGUMENT", noHostDispatch: true });
    expect(fixture.project.saveAs).not.toHaveBeenCalled();
    await expect(recovery(registry)).resolves.toMatchObject({ recoveryRequired: false });
  });
});
