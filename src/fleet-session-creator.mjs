import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { RELAY_UUID } from "./background-relay-config.mjs";
import { authorizedProject } from "./fleet-host.mjs";
import { fail, hash, SessionReceipts, targetIdentity } from "./fleet-session-protocol.mjs";
import { windowsPowerShell } from "./platform.mjs";
import { captureProjectScope, recheckProjectScope } from "./project-scope.mjs";
import { diagnosticText } from "./recipient-preflight.mjs";
import { repositoryIdentity } from "./remote-codex.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/worker-relay.mjs", import.meta.url));
const HEARTBEAT_MS = 5000;
const taskName = token => "CodexBridge-FleetSession-" + token;
const encoded = script => ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
const literal = value => "'" + value.replaceAll("'", "''") + "'";

export function windowsCreatorScript(requestId, token, { node = process.execPath, script = cli } = {}) {
  if (!RELAY_UUID.test(requestId) || !RELAY_UUID.test(token) || [node, script].some(value => /["\0\r\n]/.test(value))) throw fail("INPUT", "Invalid session creator arguments");
  const command = `--headless "${node}" "${script}" fleet-session-create --request-id ${requestId} --token ${token}`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    `$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\conhost.exe') -Argument ${literal(command)}`,
    "$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -DeleteExpiredTaskAfter (New-TimeSpan -Hours 1)",
    "$expired = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(-5)",
    "$expired.EndBoundary = (Get-Date).AddHours(1).ToString('s')",
    `Register-ScheduledTask -TaskName ${literal(taskName(token))} -Action $action -Trigger $expired -Principal $principal -Settings $settings -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${literal(taskName(token))}`,
  ].join("\n");
}

export async function launchSessionCreator({ requestId, token }, { platform = process.platform, exec = run, start = spawn } = {}) {
  if (platform === "win32") {
    const options = { windowsHide: true, timeout: 20000, maxBuffer: 65536 };
    try { await exec(windowsPowerShell(), encoded(windowsCreatorScript(requestId, token)), options); }
    catch (error) {
      await exec(windowsPowerShell(), encoded(removalScript(token)), options).catch(() => {});
      throw error;
    }
    return;
  }
  const child = start(process.execPath, [cli, "fleet-session-create", "--request-id", requestId, "--token", token], { detached: true, stdio: "ignore" });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
}

const removalScript = token => `Unregister-ScheduledTask -TaskName ${literal(taskName(token))} -Confirm:$false`;

async function removeLauncher(token) {
  if (process.platform !== "win32") return;
  await run(windowsPowerShell(), encoded(removalScript(token)), { windowsHide: true, timeout: 20000 }).catch(() => {});
}

export async function runSessionCreator({ requestId, token }, { authorize = authorizedProject, identify = repositoryIdentity, capture = captureProjectScope,
  recheck = recheckProjectScope, adapters, receipts = () => new SessionReceipts("receiver"), cleanup = removeLauncher, env = process.env } = {}) {
  if (env.AGENT_RELAY_TOKEN || env.AGENT_RELAY_WORKER_ID || env.AGENT_RELAY_ENDPOINT) throw fail("OPERATOR", "A scoped worker cannot create native sessions");
  if (!RELAY_UUID.test(requestId ?? "") || !RELAY_UUID.test(token ?? "")) throw fail("INPUT", "Invalid session creator arguments");
  const store = receipts();
  let beat;
  try {
    if (!store.beat(requestId, token)) return;
    beat = setInterval(() => { try { store.beat(requestId, token); } catch {} }, HEARTBEAT_MS);
    const record = store.creation(requestId);
    if (record?.state !== "reserved") return;
    const { create, sender, repository, prompt } = record.route;
    const resumed = store.creatorAttempts(requestId) > 1;
    const recoverOnly = record.route.nativeAttempted ?? resumed;
    let attempted = recoverOnly;
    let prepared;
    try {
      const cwd = authorize(record.route.cwd);
      const scope = capture(cwd, cwd);
      const check = () => {
        recheck(scope);
        if (authorize(record.route.cwd) !== cwd || identify(cwd) !== repository) throw fail("PROJECT", "The destination project grant or repository changed");
        if (!store.beat(requestId, token)) throw fail("BUSY", "Another creator owns this request");
      };
      check();
      const native = adapters ?? await import("./fleet-session-destination.mjs");
      const beforeWrite = () => {
        store.markCreationAttempt(requestId, token);
        attempted = true;
      };
      const result = await native.createSession({ cwd, agent: create.agent, previous: create.previous, sender, requestId, prompt, check,
        beforeWrite, recoverOnly, onPrepared(target, adapterReceipt) {
        check();
        store.bindCreation(requestId, target, { adapterReceipt }, token);
        const owner = hash([sender, repository, cwd, targetIdentity(target)]);
        prepared = { owner, digest: hash([owner, prompt]) };
      } });
      store.update(requestId, result.status, { output: result.output, adapterReceipt: result.adapterReceipt,
        ...(result.status === "running" && result.confirmed === true ? { confirmed: prepared } : {}) }, null, token);
    } catch (error) {
      const uncertain = attempted || Boolean(prepared) || error.deliveryState === "unknown" || resumed;
      const output = (diagnosticText(error.message) + (uncertain ? "" : " The work was not delivered. After fixing the cause, send it again with a new requestId.")).slice(0, 1024);
      if (!prepared && !error.creationFinal && (attempted && !recoverOnly || error.deliveryState === "unknown")
          && store.deferCreation(requestId, token, output)) return;
      store.update(requestId, uncertain ? "uncertain" : "failed", { ...store.creation(requestId)?.result,
        output, ...(uncertain && !prepared ? { final: true } : {}) }, null, token);
    }
  } finally {
    clearInterval(beat);
    try { store.releaseCreation(requestId, token); } finally { store.close(); }
    await cleanup(token);
  }
}
