import fs from "node:fs";
import path from "node:path";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { homeDir } from "./platform.mjs";
import { fileIdentity, lstatWithDeviceSync, sameFileIdentity, storagePath } from "./file-identity.mjs";
import { nativeCallSync } from "./native-helper.mjs";
import { isSharingViolation, replaceFileSync } from "./file-replace.mjs";

const sameFile = (left, right) => ["dev", "ino", "size", "mode", "uid", "nlink", "mtimeNs", "ctimeNs"].every(field => left[field] === right[field]);

const EMPTY_KEY_MS = 60 * 1000;
const MAX_DEFERRED_RECEIPTS = 32;
const KEY_TEMPORARY = /^signing-key\.[a-f0-9-]{36}\.new$/;
const keyChanged = () => Object.assign(Error("Native creation signing key changed"), { code: "NATIVE_KEY_CHANGED" });

export const creationIdValid = value => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const validProviders = providers => isDeepStrictEqual(providers, ["codex"]) || isDeepStrictEqual(providers, ["claude", "codex"]);
export function creationRequestHash(args) {
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => [k, canonical(value[k])])) : value;
  return createHash("sha256").update(JSON.stringify(canonical(args))).digest("hex");
}

export function persistCreationOutcome(store, row) {
  try { store.write(row); }
  catch (error) {
    process.stderr.write(`Could not persist the ${row.state} native creation receipt: ${error.code ?? "WRITE_FAILED"}\n`);
    try { store.saveRecovery(row); }
    catch (cause) { process.stderr.write(`Could not persist a recovery receipt: ${cause.code ?? "WRITE_FAILED"}\n`); }
  }
}

// Stores only exact native creation requests and their results. A missing or
// pending receipt never permits dispatch again, including after a restart.
export class NativeCreationReceipts {
  #directory;
  #key;
  #keyBoundary;
  #keyDirectoryBoundary;
  #keyDirectory;
  #legacy;
  #deferred = new Map();
  constructor({ directory = path.join(process.env.CODEX_HOME ?? path.join(homeDir(), ".codex"), "bridge-native-creations"), accountProviders, legacyDirectory } = {}) {
    if (accountProviders !== undefined && !validProviders(accountProviders)) throw Error("Invalid receipt account providers");
    this.accountProviders = accountProviders ? Object.freeze([...accountProviders]) : null;
    this.#directory = storagePath(directory);
    this.#keyDirectory = path.join(path.dirname(this.directory), "bridge-native-creation-authority");
    if (legacyDirectory) this.#legacy = new NativeCreationReceipts({ directory: legacyDirectory, accountProviders });
  }
  get directory() { return this.#directory; }
  #checkAccounts(accounts) {
    const providers = Object.keys(accounts ?? {}).sort();
    if (!validProviders(providers) || (this.accountProviders && !isDeepStrictEqual(providers, this.accountProviders))
        || providers.some(key => typeof accounts[key] !== "string" || !accounts[key])) throw Error("Native creation receipt binding mismatch");
  }
  #signingKey(create = false) {
    if (create) this.#createKeyDirectory();
    const directory = fs.lstatSync(this.#keyDirectory, { bigint: true });
    const canonical = fs.realpathSync.native(this.#keyDirectory);
    if (!directory.isDirectory() || directory.isSymbolicLink() ||
        process.platform !== "win32" && ((directory.mode & 0o077n) || directory.uid !== BigInt(process.getuid())) ||
        this.#keyDirectoryBoundary && (this.#keyDirectoryBoundary.path !== canonical || !sameFileIdentity(this.#keyDirectoryBoundary, fileIdentity(directory)))) {
      throw Error("Unsafe native creation authority directory");
    }
    if (process.platform === "win32" && !this.#keyDirectoryBoundary) {
      this.#assertWindowsPrivate(canonical, true);
    }
    this.#keyDirectoryBoundary ??= { path: canonical, ...fileIdentity(directory) };
    const file = path.join(canonical, "signing-key");
    if (create) this.#createKeyFile(canonical, file);
    for (let attempt = 1; ; attempt += 1) {
      try { return this.#readKey(file); }
      catch (error) {
        if (error.code === "ESTALE") throw keyChanged();
        if (attempt === 5 || error.code !== "NATIVE_KEY_CHANGED") throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
      }
    }
  }
  #createKeyDirectory() {
    if (process.platform !== "win32") {
      try { fs.mkdirSync(this.#keyDirectory, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      return;
    }
    if (fs.existsSync(this.#keyDirectory)) return;
    const temporary = `${this.#keyDirectory}.${randomUUID()}.new`;
    fs.mkdirSync(temporary, { mode: 0o700 });
    try {
      this.#protectWindowsPrivate(temporary, true);
      for (let attempt = 1; !fs.existsSync(this.#keyDirectory); attempt += 1) {
        try { fs.renameSync(temporary, this.#keyDirectory); return; }
        catch (error) {
          if (fs.existsSync(this.#keyDirectory)) break;
          if (attempt === 6 || !isSharingViolation(error)) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt);
        }
      }
    } finally { if (fs.existsSync(temporary)) fs.rmdirSync(temporary); }
  }
  #createKeyFile(directory, file) {
    const existing = lstatWithDeviceSync(file, { bigint: true, throwIfNoEntry: false });
    if (existing) {
      const names = existing.nlink > 1n ? fs.readdirSync(directory).filter(name => KEY_TEMPORARY.test(name)) : [];
      for (const name of names) {
        const linked = path.join(directory, name);
        const entry = lstatWithDeviceSync(linked, { bigint: true, throwIfNoEntry: false });
        if (entry && sameFileIdentity(fileIdentity(entry), fileIdentity(existing))) fs.rmSync(linked, { force: true });
      }
      if (!existing.isFile() || existing.size !== 0n || Date.now() - Number(existing.mtimeMs) < EMPTY_KEY_MS) return;
      fs.unlinkSync(file);
    }
    const temporary = `${file}.${randomUUID()}.new`;
    const descriptor = fs.openSync(temporary, "wx", 0o600);
    try {
      try {
        if (process.platform === "win32") this.#protectWindowsPrivate(temporary, false);
        fs.writeFileSync(descriptor, randomBytes(32));
        fs.fsyncSync(descriptor);
      } finally { fs.closeSync(descriptor); }
      try { fs.linkSync(temporary, file); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  #readKey(file) {
    const before = lstatWithDeviceSync(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size !== 32n ||
        process.platform !== "win32" && ((before.mode & 0o077n) || before.uid !== BigInt(process.getuid()))) {
      throw Object.assign(Error("Unsafe native creation signing key"), before.isFile() && before.nlink === 2n ? { code: "NATIVE_KEY_CHANGED" } : {});
    }
    if (process.platform === "win32" && !this.#keyBoundary) this.#assertWindowsPrivate(file, false);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    let key;
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || !sameFile(before, opened)) throw keyChanged();
      const bytes = Buffer.alloc(33);
      let count = 0, read;
      while (count < bytes.length && (read = fs.readSync(fd, bytes, count, bytes.length - count, count))) count += read;
      key = bytes.subarray(0, count);
      const after = fs.fstatSync(fd, { bigint: true });
      const current = lstatWithDeviceSync(file, { bigint: true });
      if (key.length !== 32 || current.isSymbolicLink() || !sameFile(opened, after) || !sameFile(after, current)) throw keyChanged();
    } finally { fs.closeSync(fd); }
    if (this.#keyBoundary && (!sameFileIdentity(this.#keyBoundary, fileIdentity(before)) || !timingSafeEqual(this.#key, key))) throw Error("Native creation signing key changed");
    this.#keyBoundary ??= fileIdentity(before);
    this.#key ??= key;
    return this.#key;
  }
  #nativeAuthority(file, directory, mode) {
    return nativeCallSync(["authority", file, directory ? "directory" : "file", mode], { timeout: 10000 }) === true;
  }
  #protectWindowsPrivate(file, directory) {
    if (this.#nativeAuthority(file, directory, "protect")) return;
    const encodedPath = Buffer.from(file, "utf8").toString("base64");
    const securityType = directory ? "DirectorySecurity" : "FileSecurity";
    const inheritance = directory ? "ContainerInherit,ObjectInherit" : "None";
    const script = `$ErrorActionPreference='Stop';$s=[Security.Principal.WindowsIdentity]::GetCurrent().User;$a=New-Object Security.AccessControl.${securityType};$a.SetOwner($s);$a.SetAccessRuleProtection($true,$false);$r=New-Object Security.AccessControl.FileSystemAccessRule($s,'FullControl','${inheritance}','None','Allow');$a.AddAccessRule($r);Set-Acl -LiteralPath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))) -AclObject $a`;
    this.#runWindowsAclScript(script);
  }
  #assertWindowsPrivate(file, directory) {
    if (this.#nativeAuthority(file, directory, "assert")) return;
    const encodedPath = Buffer.from(file, "utf8").toString("base64");
    const script = `
      $ErrorActionPreference = 'Stop'
      $acl = Get-Acl -LiteralPath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}')))
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      if (${directory ? "$true" : "$false"} -and !$acl.AreAccessRulesProtected) { throw 'Unprotected native authority' }
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid) { throw 'Unexpected native authority owner' }
      $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
      foreach ($rule in $rules) {
        if ($rule.IdentityReference.Value -ne $sid -or $rule.AccessControlType -ne 'Allow') { throw 'Unexpected native authority access' }
      }
      if ($rules.Count -ne 1) { throw 'Ambiguous native authority access' }
    `;
    this.#runWindowsAclScript(script);
  }
  #runWindowsAclScript(script) {
    const shellDirectory = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
    env.PSModulePath = path.win32.join(shellDirectory, "Modules");
    execFileSync(path.win32.join(shellDirectory, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env, stdio: "pipe", windowsHide: true, timeout: 10000 });
  }
  #signature(row, create = false) {
    const { signature, ...payload } = row;
    return createHmac("sha256", this.#signingKey(create)).update("native-creation-receipt-v1\0").update(creationRequestHash(payload)).digest("hex");
  }
  file(id, create = true) {
    if (!creationIdValid(id)) throw Error("Invalid native creation receipt id");
    const directory = storagePath(this.#directory);
    if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (!st && !create && !this.boundary) return null;
    if (!st) throw Error("Native creation receipt directory changed");
    if (!st.isDirectory() || st.isSymbolicLink()) throw Error("Unsafe native creation receipt directory");
    const canonical = fs.realpathSync.native(directory);
    if (this.boundary && (this.boundary.path !== canonical || !sameFileIdentity(this.boundary, fileIdentity(st)))) throw Error("Native creation receipt directory changed");
    this.boundary ??= { path: canonical, ...fileIdentity(st) };
    this.#directory = canonical;
    return path.join(canonical, id + ".json");
  }
  read(id, accounts, hash) {
    this.#checkAccounts(accounts);
    return this.#readCurrent(id, accounts, hash) ?? this.#readLegacy(id, accounts, hash);
  }
  #readLegacy(id, accounts, hash) {
    if (!this.#legacy) return null;
    const home = fs.lstatSync(storagePath(path.dirname(this.#legacy.directory)), { throwIfNoEntry: false });
    if (home && (home.isSymbolicLink() || !home.isDirectory())) throw Error("Unsafe legacy native creation home");
    return this.#legacy.#readCurrent(id, accounts, hash);
  }
  #readCurrent(id, accounts, hash) {
    const pending = this.#readRecord(id, accounts, hash);
    if (pending?.state !== "pending") return pending;
    const recovery = this.#readRecord(id, accounts, hash, ".result");
    const deferred = this.#deferred.get(id);
    if (!recovery && !deferred) return pending;
    if (!recovery && deferred.reservation !== pending.signature) throw Error("Native creation reservation changed");
    const outcome = recovery ?? JSON.parse(deferred.bytes);
    if (outcome.state === "pending" && !outcome.workspaceCheck || outcome.executorThreadId !== pending.executorThreadId) throw Error("Native creation recovery binding mismatch");
    if (recovery?.state === "pending") return recovery;
    try {
      this.write(outcome);
      this.#deferred.delete(id);
    } catch {}
    return outcome;
  }
  #readRecord(id, accounts, hash, suffix = "") {
    const base = this.file(id, false);
    if (!base) return null;
    const file = base + suffix;
    let fd, receiptFound = false;
    try {
      const before = lstatWithDeviceSync(file, { bigint: true });
      receiptFound = true;
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 1024n * 1024n) throw Error("Unsafe native creation receipt");
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || !sameFile(before, opened)) throw Error("Native creation receipt changed");
      const bytes = Buffer.alloc(1024 * 1024 + 1);
      let count = 0, n;
      while ((n = fs.readSync(fd, bytes, count, bytes.length - count, count))) { count += n; if (count > 1024 * 1024) throw Error("Oversized native creation receipt"); }
      const after = fs.fstatSync(fd, { bigint: true });
      const current = lstatWithDeviceSync(this.file(id, false) + suffix, { bigint: true });
      if (current.isSymbolicLink() || !sameFile(opened, after) || !sameFile(after, current) || BigInt(count) !== opened.size) throw Error("Native creation receipt changed");
      const row = JSON.parse(bytes.subarray(0, count).toString());
      if (row.version !== 1 || row.id !== id || row.hash !== hash || creationRequestHash(row.args) !== hash ||
          !isDeepStrictEqual(row.accounts, accounts) ||
          typeof row.executorThreadId !== "string" || !["pending", "completed", "failed"].includes(row.state)) throw Error("Native creation receipt binding mismatch");
      if (typeof row.signature !== "string" || !/^[a-f0-9]{64}$/.test(row.signature) ||
          !timingSafeEqual(Buffer.from(row.signature, "hex"), Buffer.from(this.#signature(row), "hex"))) throw Error("Native creation receipt signature is invalid; ownership recovery is blocked");
      return row;
    } catch (e) { if (e.code === "ENOENT" && !receiptFound) return null; throw e; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  reserve(id, args, accounts, executorThreadId) {
    const row = { version: 1, id, hash: creationRequestHash(args), args, accounts, executorThreadId, state: "pending" };
    this.#checkAccounts(accounts);
    if (this.#deferred.has(id) || this.#readLegacy(id, accounts, row.hash) ||
        fs.lstatSync(this.file(id) + ".result", { throwIfNoEntry: false })) throw Object.assign(Error("Native creation was already reserved"), { code: "EEXIST" });
    if (this.#deferred.size >= MAX_DEFERRED_RECEIPTS) throw Error("Native creation storage is unavailable");
    this.write(row, true); return row;
  }
  saveRecovery(row) {
    this.#checkAccounts(row.accounts);
    const pending = this.#readRecord(row.id, row.accounts, row.hash);
    if (pending?.state !== "pending" || pending.executorThreadId !== row.executorThreadId ||
        !(["completed", "failed"].includes(row.state) || row.state === "pending" && row.workspaceCheck) ||
        creationRequestHash(row.args) !== pending.hash) throw Error("Native creation recovery binding mismatch");
    const bytes = this.#encode(row, false);
    try { this.#persist(this.file(row.id, false) + ".result", bytes, false); }
    catch (error) {
      if (this.#deferred.size < MAX_DEFERRED_RECEIPTS) this.#deferred.set(row.id, { reservation: pending.signature, bytes });
      throw error;
    }
  }
  #encode(row, exclusive) {
    const bytes = JSON.stringify({ ...row, signature: this.#signature(row, exclusive) });
    if (Buffer.byteLength(bytes) > 1024 * 1024) throw Error("Oversized native creation receipt");
    return bytes;
  }
  write(row, exclusive = false) {
    this.#checkAccounts(row.accounts);
    this.#persist(this.file(row.id), this.#encode(row, exclusive), exclusive);
  }
  #persist(file, bytes, exclusive) {
    const tmp = exclusive ? file : file + "." + randomUUID() + ".pending";
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (!exclusive) replaceFileSync(tmp, file);
    } catch (error) {
      if (!exclusive) fs.rmSync(tmp, { force: true });
      throw error;
    }
  }
}
