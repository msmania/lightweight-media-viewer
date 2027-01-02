// Who may sign in, and what each account may do. APP_PASSWORD is the owner, who
// may do everything; the optional ACCOUNTS adds more, separated by ";":
// family,<password>,dl;friends,<password>,+shared,!secret
import { MIN_PASSWORD, passwordMatches, tokenValid, type Purpose } from './session.ts';

export interface Account {
  name: string;
  password: string;
  /** May save original files. */
  download: boolean;
  /** May edit tags. */
  edit: boolean;
  /** Sees only files with at least one of these. Empty means no such limit. */
  onlyTags: string[];
  /** Never sees files with any of these, whatever `onlyTags` says. */
  exceptTags: string[];
}

/** Its message is safe to show: it never holds a password. */
export class SettingsError extends Error {}

const fold = (tag: string) => tag.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Refuses anything doubtful: a misspelled limit must not quietly show everything. */
export function readAccounts(ownerPassword: string | undefined, setting: string | undefined): Account[] {
  const tooShort = (password: unknown) => typeof password !== 'string' || password.length < MIN_PASSWORD;
  if (tooShort(ownerPassword)) throw new SettingsError(`APP_PASSWORD needs at least ${MIN_PASSWORD} characters.`);
  const accounts: Account[] = [{ name: 'owner', password: ownerPassword!, download: true, edit: true, onlyTags: [], exceptTags: [] }];
  if (!setting?.trim()) return accounts;

  for (const [i, text] of setting.split(';').entries()) {
    if (!text.trim()) continue;
    // Never quotes the text: a stray separator can put part of a password anywhere.
    const fail = (problem: string) => { throw new SettingsError(`ACCOUNTS, account ${i + 1}: ${problem}`); };
    const [name = '', password = '', ...roles] = text.split(',').map((part) => part.trim());
    if (!name) fail('needs a name.');
    if (tooShort(password)) fail(`needs a password of at least ${MIN_PASSWORD} characters, without "," or ";".`);
    if (accounts.some((a) => a.name === name)) fail('has the same name as another account.');
    if (accounts.some((a) => a.password === password)) fail('has the same password as another account.');

    const account: Account = { name, password, download: false, edit: false, onlyTags: [], exceptTags: [] };
    for (const role of roles) {
      const tag = fold(role.slice(1));
      if (role === 'dl') account.download = true;
      else if (role === 'edit') account.edit = true;
      else if (role[0] === '+' && tag) account.onlyTags.push(tag);
      else if (role[0] === '!' && tag) account.exceptTags.push(tag);
      else fail('has an unknown role. Roles are dl, edit, +tag and !tag.');
    }
    if (account.edit && limited(account)) fail('edit cannot be combined with tags, since editing tags would lift the limit.');
    accounts.push(account);
  }
  return accounts;
}

/** Sees only part of the library. */
export const limited = (account: Account) => account.onlyTags.length + account.exceptTags.length > 0;

export function maySee({ onlyTags, exceptTags }: Account, tags: string[] = []): boolean {
  const has = (wanted: string[]) => tags.some((tag) => wanted.includes(fold(tag)));
  return (!onlyTags.length || has(onlyTags)) && !has(exceptTags);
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
