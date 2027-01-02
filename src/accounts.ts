// Who may sign in, and what each account may do. APP_PASSWORD is the owner, who
// may do everything; the optional ACCOUNTS adds more, separated by "|":
// family;<password>;dl|friends;<password>;+shared:!secret
import { MIN_PASSWORD, passwordMatches, tokenValid, type Purpose } from './session.ts';

export interface Account {
  name: string;
  password: string;
  /** May save original files. */
  download: boolean;
  /** May edit tags. */
  edit: boolean;
  /** Sees the files that fit at least one of these, or every file when there are none. */
  rules: Rule[];
}

/** Fits files that have every tag in `all` and no tag in `none`. */
interface Rule {
  all: string[];
  none: string[];
}

/** Its message is safe to show: it never holds a password. */
export class SettingsError extends Error {}

const fold = (tag: string) => tag.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Refuses anything doubtful: a misspelled limit must not quietly show everything. */
export function readAccounts(ownerPassword: string | undefined, setting: string | undefined): Account[] {
  const tooShort = (password: unknown) => typeof password !== 'string' || password.length < MIN_PASSWORD;
  if (tooShort(ownerPassword)) throw new SettingsError(`APP_PASSWORD needs at least ${MIN_PASSWORD} characters.`);
  const accounts: Account[] = [{ name: 'owner', password: ownerPassword!, download: true, edit: true, rules: [] }];
  if (!setting?.trim()) return accounts;

  for (const [i, text] of setting.split('|').entries()) {
    // Never quotes the text: a stray separator can put part of a password anywhere.
    const fail = (problem: string): never => { throw new SettingsError(`ACCOUNTS, account ${i + 1}: ${problem}`); };
    const [name = '', password = '', roles = '', ...rest] = text.split(';').map((part) => part.trim());
    if (rest.length) fail('has too many parts. Write name;password;roles, and no ";" or "|" in the password.');
    if (!name) fail('needs a name.');
    if (tooShort(password)) fail(`needs a password of at least ${MIN_PASSWORD} characters.`);
    if (accounts.some((a) => a.name === name)) fail('has the same name as another account.');
    if (accounts.some((a) => a.password === password)) fail('has the same password as another account.');

    const account: Account = { name, password, download: false, edit: false, rules: [] };
    for (const role of roles ? roles.split(',').map((r) => r.trim()) : []) {
      if (role === 'dl') account.download = true;
      else if (role === 'edit') account.edit = true;
      else account.rules.push(readRule(role) ?? fail('has an unknown role. Roles are dl, edit, and tags such as +shared:!secret.'));
    }
    if (account.rules.length > 1 && account.rules.some((rule) => !rule.all.length)) {
      // "+shared,!secret" would show secret files that are also shared.
      fail('has a role with only "!" tags next to other tag roles. Join tags that belong together with ":", as in +shared:!secret.');
    }
    if (account.edit && limited(account)) fail('edit cannot be combined with tags, since editing tags would lift the limit.');
    accounts.push(account);
  }
  return accounts;
}

/** Reads "+shared:!secret". Undefined when it is anything else. */
function readRule(role: string): Rule | undefined {
  const rule: Rule = { all: [], none: [] };
  for (const part of role.split(':').map((p) => p.trim())) {
    const tag = fold(part.slice(1));
    if (!/^[+!]/.test(part) || !tag) return undefined;
    (part[0] === '+' ? rule.all : rule.none).push(tag);
  }
  return rule;
}

/** Sees only part of the library. */
export const limited = (account: Account) => account.rules.length > 0;

export function maySee({ rules }: Account, tags: string[] = []): boolean {
  const has = new Set(tags.map(fold));
  return !rules.length || rules.some(({ all, none }) => all.every((t) => has.has(t)) && !none.some((t) => has.has(t)));
}

// The password picks the account, both here and in tokens, which are keyed by it.

export async function accountByPassword(accounts: Account[], password: string): Promise<Account | undefined> {
  for (const account of accounts) if (await passwordMatches(password, account.password)) return account;
  return undefined;
}

export async function accountByToken(accounts: Account[], purpose: Purpose, token: string | null | undefined): Promise<Account | undefined> {
  if (!token) return undefined;
  for (const account of accounts) if (await tokenValid(purpose, token, account.password)) return account;
  return undefined;
}
