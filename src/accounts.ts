// Who may sign in, and what each account may do. APP_PASSWORD is the owner, who
// may do everything; the optional ACCOUNTS adds more as JSON:
// [{"name": "family", "password": "...", "download": true, "onlyTags": ["shared"], "exceptTags": ["secret"]}]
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

const FIELDS = ['name', 'password', 'download', 'edit', 'onlyTags', 'exceptTags'];
const fold = (tag: string) => tag.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Refuses anything doubtful: a misspelled limit must not quietly show everything. */
export function readAccounts(ownerPassword: string | undefined, json: string | undefined): Account[] {
  const tooShort = (password: unknown) => typeof password !== 'string' || password.length < MIN_PASSWORD;
  if (tooShort(ownerPassword)) throw new SettingsError(`APP_PASSWORD needs at least ${MIN_PASSWORD} characters.`);
  const accounts: Account[] = [{ name: 'owner', password: ownerPassword!, download: true, edit: true, onlyTags: [], exceptTags: [] }];
  if (!json?.trim()) return accounts;

  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    // The parser's own message quotes the text, passwords included.
    throw new SettingsError('ACCOUNTS is not valid JSON.');
  }
  if (!Array.isArray(list)) throw new SettingsError('ACCOUNTS must be a list: [{"name": ..., "password": ...}]');
  for (const [i, given] of list.entries()) {
    const fail = (problem: string) => { throw new SettingsError(`ACCOUNTS, account ${i + 1}: ${problem}`); };
    if (!given || typeof given !== 'object' || Array.isArray(given)) fail('must be an object.');
    const { name, password, download = false, edit = false, onlyTags = [], exceptTags = [] } = given as Record<string, unknown>;
    if (Object.keys(given).some((field) => !FIELDS.includes(field))) fail(`has an unknown field. The fields are ${FIELDS.join(', ')}.`);
    if (typeof name !== 'string' || !name.trim()) fail('needs a name.');
    if (tooShort(password)) fail(`needs a password of at least ${MIN_PASSWORD} characters.`);
    if (typeof download !== 'boolean' || typeof edit !== 'boolean') fail('download and edit must be true or false.');
    for (const tags of [onlyTags, exceptTags]) {
      if (!Array.isArray(tags) || !tags.every((t) => typeof t === 'string' && fold(t))) fail('onlyTags and exceptTags must be lists of tags.');
    }
    const account = { name, password, download, edit, onlyTags: (onlyTags as string[]).map(fold), exceptTags: (exceptTags as string[]).map(fold) } as Account;
    if ('onlyTags' in given && !account.onlyTags.length) fail('onlyTags is empty. Leave it out to show every file.');
    if (edit && limited(account)) fail('edit cannot be combined with onlyTags or exceptTags, since editing tags would lift the limit.');
    if (accounts.some((a) => a.name === name)) fail('has the same name as another account.');
    if (accounts.some((a) => a.password === password)) fail('has the same password as another account.');
    accounts.push(account);
  }
  return accounts;
}

/** Sees only part of the library. */
export const limited = (account: Account) => account.onlyTags.length + account.exceptTags.length > 0;

export function maySee(account: Account, tags: string[] = []): boolean {
  const has = (wanted: string[]) => tags.some((tag) => wanted.includes(fold(tag)));
  return (!account.onlyTags.length || has(account.onlyTags)) && !has(account.exceptTags);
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
