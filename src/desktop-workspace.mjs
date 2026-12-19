import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureDesktopProjectScope, recheckProjectScope } from "./project-scope.mjs";

export function desktopDirectory(cwd, { project = false } = {}) {
  const windows = process.platform === "win32";
  if (typeof cwd !== "string" || cwd.trim() !== cwd || !path.isAbsolute(cwd) ||
      !/^(?:[a-z]:[\\/]|\/(?!\/))[^\x00-\x1f\x7f]*$/i.test(cwd) || (windows && !/^[a-z]:[\\/]/i.test(cwd))) {
    throw new Error("Desktop preparation requires an absolute local directory.");
  }
  const root = path.parse(cwd).root;
  const components = cwd.slice(root.length).split(windows ? /[\\/]/ : "/").filter(Boolean);
  if ((!project && !components.length) || components.some(name => name === ".." || name === "." || (project && name.toLowerCase() === ".git") ||
      (windows && (/[<>:"|?*]|[ .]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))))) {
    throw new Error("Unsafe Desktop path. Use an exact local directory without traversal or reserved names.");
  }
  return path.join(root, ...components);
}

function nearest(cwd) {
  const missing = [];
  for (let candidate = desktopDirectory(cwd, { project: true }); ; candidate = path.dirname(candidate)) {
    const entry = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (entry) {
      if (!fs.statSync(candidate).isDirectory()) throw new Error("A Desktop project path component is not a directory.");
      return { candidate, missing };
    }
    if (path.dirname(candidate) === candidate) throw new Error("Desktop project has no accessible parent directory.");
    missing.unshift(path.basename(candidate));
  }
}

export function planDesktopWorkspace({ cwd, senderCwd, rootPolicy, assertCwd = () => {} }) {
  const { candidate, missing } = nearest(cwd);
  if (missing.length && rootPolicy?.enabled && rootPolicy.mode !== "project-policy") {
    throw new Error("Pinned roots require an existing project directory.");
  }
  const scope = captureDesktopProjectScope(senderCwd, candidate);
  const parent = scope.recipient.path;
  const destination = desktopDirectory(path.join(parent, ...missing), { project: true });
  const restricted = rootPolicy?.enabled;
  const bindings = restricted ? [rootPolicy.capture(senderCwd), rootPolicy.capture(candidate)] : [];
  if (missing.length && (parent === path.parse(parent).root || !path.relative(fs.realpathSync.native(os.homedir()), parent))) {
    throw new Error("Desktop preparation requires a specific project parent below the home or filesystem root.");
  }
  function check() {
    recheckProjectScope(scope);
    for (const binding of bindings) rootPolicy.recheck(binding);
    rootPolicy?.assertDiscoverySource?.(cwd);
    rootPolicy?.assertDiscoverySource?.(destination);
    assertCwd(parent);
    if (!restricted) assertCwd(destination);
  }
  check();
  return {
    cwd: destination,
    missing: Boolean(missing.length),
    recheck: check,
    prepare() {
      let current = parent;
      let binding = scope;
      let created = false;
      const recheck = () => {
        check();
        if (binding !== scope) recheckProjectScope(binding);
        assertCwd(current);
        if (restricted) rootPolicy.assert(current);
        if (current === destination && path.relative(destination, fs.realpathSync.native(cwd))) {
          throw new Error("Desktop project directory changed during preparation.");
        }
      };
      for (const component of missing) {
        recheck();
        current = path.join(current, component);
        try {
          fs.mkdirSync(current, { mode: 0o700 });
          created = true;
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
        const entry = fs.lstatSync(current);
        if (!entry.isDirectory() || entry.isSymbolicLink() || path.relative(current, fs.realpathSync.native(current))) {
          throw new Error("A new Desktop directory was redirected during preparation.");
        }
        binding = captureDesktopProjectScope(senderCwd, current);
      }
      recheck();
      return { cwd: destination, created, identity: binding.recipient.identity, recheck };
    },
  };
}
