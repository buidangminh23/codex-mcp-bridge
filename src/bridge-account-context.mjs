import { readClaudeAccountContext } from "./desktop-account-context.mjs";
import { readCodexAccountContext } from "./codex-account-context.mjs";
import { preflightFailure } from "./recipient-preflight.mjs";
import { assertClaudeSessionProcess, listClaudeSessions } from "./peer-protocol.mjs";
import { readClaudeDesktopContext } from "./claude-desktop-context.mjs";

const unsolicitedAccountInspections = new WeakSet();
const MAX_SESSION_CANDIDATES = 8192;

export function readBridgeAccounts({ env = process.env } = {}) {
  return { claude: readClaudeAccountContext({ env }), codex: readCodexAccountContext({ env }) };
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
  const current = accountIdentity(accounts, providers);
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

export function assertAccountIdentity(expected, accounts = readBridgeAccounts()) {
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
    const selected = accountIdentity(accounts);
    if (!selected) return false;
    const sessions = listSessions();
    if (!Array.isArray(sessions) || sessions.length > MAX_SESSION_CANDIDATES) return false;
    const matches = sessions.filter((session) => session?.alive === true && session.socket === record.fromSocket);
    if (matches.length !== 1 || matches[0].entrypoint !== "claude-desktop") return false;
    const session = matches[0];
    assertProcess(session);
    const context = readContext(session, accounts.claude);
    if (context?.status !== "matched" || context.accountFingerprint !== selected.claude) return false;
    if (!sameAccountIdentity(selected, readAccounts())) return false;
    record.accountContext = selected;
    return true;
  } catch {
    return false;
  }
}
