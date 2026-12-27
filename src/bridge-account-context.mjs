import path from "node:path";
import { readClaudeAccountContext, readClaudeAccountProfiles } from "./desktop-account-context.mjs";
import { readCodexAccountContext } from "./codex-account-context.mjs";
import { preflightFailure } from "./recipient-preflight.mjs";
import { assertClaudeSessionProcess, listClaudeSessions } from "./peer-protocol.mjs";
import { readClaudeDesktopContext } from "./claude-desktop-context.mjs";

const unsolicitedAccountInspections = new WeakSet();
const MAX_SESSION_CANDIDATES = 8192;

export function readBridgeAccounts({ env = process.env, identity } = {}) {
  const providers = identityProviders(identity) ?? PROVIDERS;
  return {
    ...(providers.includes("claude") ? { claude: readClaudeAccountContext({ env }), claudeProfiles: readClaudeAccountProfiles({ env }) } : {}),
    ...(providers.includes("codex") ? { codex: readCodexAccountContext({ env }) } : {}),
  };
}

export function claudeAccounts(accounts) {
  return [accounts?.claude, ...(accounts?.claudeProfiles ?? [])].filter((account) => account?.status === "verified" && account.fingerprint);
}

export function selectClaudeAccount(accounts, fingerprint) {
  if (!fingerprint || accounts?.claude?.fingerprint === fingerprint) return accounts;
  const available = claudeAccounts(accounts);
  const claude = available.find((account) => account.fingerprint === fingerprint);
  return claude ? { ...accounts, claude, claudeProfiles: available.filter((account) => account !== claude) } : accounts;
}

export function namedClaudeAccounts(accounts) {
  return claudeAccounts(accounts).map((account) => ({ name: account.root ? path.basename(account.root) : "Claude", fingerprint: account.fingerprint, main: account === accounts.claude }));
}

export function selectNamedClaudeAccount(accounts, wanted, { platform = process.platform } = {}) {
  const available = namedClaudeAccounts(accounts);
  const needle = wanted.trim().toLowerCase();
  const matches = available.filter(({ name, fingerprint }) => name.toLowerCase() === needle || fingerprint === needle);
  if (matches.length !== 1) {
    throw preflightFailure("CLAUDE_ACCOUNT_NOT_FOUND", `No single signed-in Claude Desktop account matches ${JSON.stringify(wanted.slice(0, 80))}. Available: ${available.map(({ name }) => name).join(", ") || "none"}.`);
  }
  if (!matches[0].main && platform !== "darwin") {
    throw preflightFailure("CLAUDE_ACCOUNT_SELECTION_UNAVAILABLE", "Choosing another Claude Desktop window is supported on macOS only. Send to an existing session of that account instead.");
  }
  return selectClaudeAccount(accounts, matches[0].fingerprint);
}

export function inspectClaudeAccountMatch(accounts, session, readContext = (entry, account) => readClaudeDesktopContext(entry, { account })) {
  let match, fallback, conflict;
  for (const account of claudeAccounts(accounts)) {
    const context = readContext(session, account);
    fallback ??= context;
    if (context?.status !== "matched") {
      if (context?.status !== "missing" || context.diagnostic) conflict ??= context;
      continue;
    }
    if (match && (match.account.fingerprint !== account.fingerprint || match.context.taskId !== context.taskId)) {
      return { status: "ambiguous", context: { status: "ambiguous", reason: "Several signed-in Claude profiles claim this session under different accounts or tasks." } };
    }
    match ??= { status: "matched", account, context };
  }
  if (match && !conflict) return match;
  return { status: "missing", context: conflict ?? fallback ?? { status: "missing", reason: "No verified Claude Desktop account owns this session." } };
}

export function matchClaudeAccount(accounts, session, readContext) {
  const match = inspectClaudeAccountMatch(accounts, session, readContext);
  return match.status === "matched" ? { account: match.account, context: match.context } : null;
}

const PROVIDERS = Object.freeze(["claude", "codex"]);
const LABEL = Object.freeze({ claude: "Claude", codex: "Codex" });

function requiredProviders(providers = PROVIDERS) {
  if (!Array.isArray(providers) || !providers.length || providers.some((provider) => !PROVIDERS.includes(provider))
    || new Set(providers).size !== providers.length) throw new TypeError("Account providers must be a non-empty subset of claude and codex");
  return PROVIDERS.filter((provider) => providers.includes(provider));
}

function verifiedAccount(accounts, provider) {
  return accounts?.[provider]?.status === "verified" && typeof accounts[provider].fingerprint === "string" && Boolean(accounts[provider].fingerprint);
}

function identityProviders(identity) {
  if (!identity || typeof identity !== "object") return null;
  const keys = Object.keys(identity);
  if (!keys.length || keys.some((key) => !PROVIDERS.includes(key) || typeof identity[key] !== "string" || !identity[key])) return null;
  return PROVIDERS.filter((provider) => keys.includes(provider));
}

export function accountIdentity(accounts, providers = PROVIDERS) {
  const required = requiredProviders(providers);
  if (required.some((provider) => !verifiedAccount(accounts, provider))) return null;
  return Object.freeze(Object.fromEntries(required.map((provider) => [provider, accounts[provider].fingerprint])));
}

export function sameAccountIdentity(expected, accounts) {
  const providers = identityProviders(expected);
  if (!providers) return false;
  const current = accountIdentity(selectClaudeAccount(accounts, expected.claude), providers);
  return Boolean(current && providers.every((provider) => expected[provider] === current[provider]));
}

export function requireBridgeAccounts(accounts, { providers = PROVIDERS } = {}) {
  for (const provider of requiredProviders(providers)) {
    if (!verifiedAccount(accounts, provider)) {
      throw preflightFailure("BRIDGE_ACCOUNT_UNVERIFIED", `${LABEL[provider]} account is ${accounts?.[provider]?.status ?? "unavailable"}: ${accounts?.[provider]?.reason ?? "No current account evidence"}. Finish signing in; the next call will discover the account again.`);
    }
  }
  return accountIdentity(accounts, providers);
}

export function assertAccountIdentity(expected, accounts = readBridgeAccounts({ identity: expected })) {
  if (!sameAccountIdentity(expected, accounts)) {
    const providers = identityProviders(expected) ?? PROVIDERS;
    const unverified = providers.filter((provider) => accounts?.[provider]?.status !== "verified")
      .map((provider) => `${LABEL[provider]} is ${accounts?.[provider]?.status ?? "unavailable"}: ${accounts?.[provider]?.reason ?? "No account evidence"}`);
    const names = providers.map((provider) => LABEL[provider]).join(" or ");
    const error = preflightFailure("BRIDGE_ACCOUNT_CHANGED", `The ${names} account changed or signed out while this operation was pending.${unverified.length ? ` ${unverified.join("; ")}` : ""} Its original destination was preserved; discover the current account before sending new work.`);
    error.code = "BRIDGE_ACCOUNT_CHANGED";
    throw error;
  }
}

export function publicAccountState(account) {
  return { status: account?.status ?? "unavailable", fingerprint: account?.fingerprint ?? null, reason: account?.reason ?? "No account evidence" };
}

export function bindUnsolicitedClaudeMessageAccount(record, {
  readAccounts = readBridgeAccounts,
  listSessions = listClaudeSessions,
  assertProcess = assertClaudeSessionProcess,
  readContext = (session, account) => readClaudeDesktopContext(session, { account }),
  hasPendingSource = () => false,
} = {}) {
  if (!record || typeof record !== "object" || record.accountContext != null || record.inReplyTo != null
      || unsolicitedAccountInspections.has(record)) return false;
  unsolicitedAccountInspections.add(record);
  if (typeof record.fromSocket !== "string" || !record.fromSocket) return false;
  try {
    if (hasPendingSource(record.fromSocket)) return false;
    const accounts = readAccounts();
    if (!claudeAccounts(accounts).length) return false;
    const sessions = listSessions();
    if (!Array.isArray(sessions) || sessions.length > MAX_SESSION_CANDIDATES) return false;
    const matches = sessions.filter((session) => session?.alive === true && session.socket === record.fromSocket);
    if (matches.length !== 1 || matches[0].entrypoint !== "claude-desktop") return false;
    const session = matches[0];
    assertProcess(session);
    const match = matchClaudeAccount(accounts, session, readContext);
    if (!match) return false;
    const selected = accountIdentity(selectClaudeAccount(accounts, match.account.fingerprint));
    if (!selected || match.context.accountFingerprint !== selected.claude) return false;
    if (!sameAccountIdentity(selected, readAccounts())) return false;
    record.accountContext = selected;
    return true;
  } catch {
    return false;
  }
}
