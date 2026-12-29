/**
 * Voicemail (Work → Voicemail): a user's own mailbox, read straight from Asterisk's spool.
 *
 *   <VOICEMAIL_SPOOL_DIR>/<context>/<mailbox>/<INBOX|Old>/msgNNNN.<txt|wav|WAV|gsm|...>
 *
 * Each message is a numbered set of files sharing one `msgNNNN` stem: a `.txt` of key=value
 * lines (callerid, origdate, origtime, duration, ...) and the recording in one or more formats.
 * Asterisk needs the numbers in a folder to run 0000, 0001, ... without a gap, so deleting or
 * moving a message renumbers the rest.
 *
 * Everything here is scoped to the caller's own mailbox: the mailbox is derived from the
 * caller's extension on the server (ps_endpoints.mailboxes, else the extension itself) and
 * never taken from a request. A folder is one of FOLDERS and a message id is a 0-9999
 * integer, so no request value reaches a path unchecked.
 *
 * The tab is switched per extension by gui_privs.TAB_voicemail (as in PhoneManager); admins
 * are not held to it.
 */

import * as fs from 'fs';
import * as path from 'path';
import { env } from '../core/config';
import { HttpError } from '../api/http-error';
import { query, queryOne } from '../db/pool';
import { getGuiPriv, mailboxOf, voicemailContext } from './my-extension';

export const FOLDERS = ['INBOX', 'Old'] as const;
export type Folder = (typeof FOLDERS)[number];

/** Audio formats a browser can play, best first. Anything else is listed but not playable. */
const PLAYABLE = ['wav', 'WAV'];
const MSG_RE = /^msg(\d{4})\.(.+)$/;

export function spoolRoot(): string {
  return env('VOICEMAIL_SPOOL_DIR', '/var/spool/asterisk/voicemail').trim() || '/var/spool/asterisk/voicemail';
}

export interface VoicemailMessage {
  id: number;
  folder: Folder;
  caller: string;
  caller_name: string;
  caller_number: string;
  /** 'YYYY-MM-DD HH:MM:SS' local time, or '' when the .txt has none. */
  date: string;
  duration: number;
  playable: boolean;
  formats: string[];
  /** Asterisk's "Urgent" flag. */
  urgent: boolean;
}

export interface VoicemailList {
  allowed: boolean;
  mailbox: string | null;
  counts: Record<Folder, number>;
  folder: Folder;
  messages: VoicemailMessage[];
}

const MAILBOX_RE = /^[A-Za-z0-9_-]{1,40}$/;

export function parseFolder(v: unknown): Folder {
  const f = FOLDERS.find((x) => x === v);
  if (!f) throw new HttpError(400, 'Folder must be INBOX or Old');
  return f;
}

export function parseIds(v: unknown): number[] {
  if (!Array.isArray(v) || v.length === 0) throw new HttpError(400, 'Select at least one message');
  const ids = v.map((x) => Number(x));
  if (ids.some((n) => !Number.isInteger(n) || n < 0 || n > 9999)) throw new HttpError(400, 'Invalid message id');
  return [...new Set(ids)];
}

const stem = (n: number) => `msg${String(n).padStart(4, '0')}`;

function folderDir(mailbox: string, folder: Folder): string {
  return path.join(spoolRoot(), voicemailContext(), mailbox, folder);
}

/** True when the caller may use voicemail: an admin, or an extension whose TAB_voicemail is on. */
export async function voicemailAllowed(role: string, extension: string | null): Promise<boolean> {
  if (role === 'admin') return true;
  return getGuiPriv(String(extension ?? ''), 'TAB_voicemail');
}

export async function requireVoicemail(role: string, extension: string | null): Promise<string> {
  const mailbox = await mailboxOf(extension);
  if (!(await voicemailAllowed(role, extension))) throw new HttpError(403, 'Voicemail is not enabled for your extension');
  return mailbox;
}

function readdirSafe(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** `msgNNNN` -> its files (name -> extension), for the numbers present in a folder. */
function groupFiles(dir: string): Map<number, Map<string, string>> {
  const out = new Map<number, Map<string, string>>();
  for (const name of readdirSafe(dir)) {
    const m = MSG_RE.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    if (!out.has(n)) out.set(n, new Map());
    out.get(n)!.set(m[2], name);
  }
  return out;
}

/** The key=value lines of a message's .txt. */
export function parseMessageInfo(text: string): Record<string, string> {
  const info: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    info[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return info;
}

/** `"Name" <1234>` or `1234` or `<1234>` -> name and number. */
export function splitCallerId(raw: string): { name: string; number: string } {
  const s = raw.trim();
  const m = /^"?([^"<]*?)"?\s*<([^>]*)>$/.exec(s);
  if (m) return { name: m[1].trim(), number: m[2].trim() };
  return { name: '', number: s };
}

function formatOrigDate(info: Record<string, string>): string {
  const ts = Number(info.origtime);
  if (Number.isFinite(ts) && ts > 0) {
    const d = new Date(ts * 1000);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  return info.origdate ?? '';
}

function readMessages(mailbox: string, folder: Folder): VoicemailMessage[] {
  const dir = folderDir(mailbox, folder);
  const out: VoicemailMessage[] = [];
  for (const [n, files] of [...groupFiles(dir).entries()].sort((a, b) => a[0] - b[0])) {
    const txt = files.get('txt');
    if (!txt) continue;
    let info: Record<string, string> = {};
    try {
      info = parseMessageInfo(fs.readFileSync(path.join(dir, txt), 'utf8'));
    } catch {
      /* an unreadable .txt still lists, with blanks */
    }
    const caller = info.callerid ?? '';
    const { name, number } = splitCallerId(caller);
    const formats = [...files.keys()].filter((e) => e !== 'txt');
    out.push({
      id: n,
      folder,
      caller,
      caller_name: name,
      caller_number: number,
      date: formatOrigDate(info),
      duration: Number(info.duration) || 0,
      playable: formats.some((f) => PLAYABLE.includes(f)),
      formats,
      urgent: /urgent/i.test(info.flag ?? '') || /urgent/i.test(info.category ?? ''),
    });
  }
  // Newest first.
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
}

export async function listVoicemail(role: string, extension: string | null, folderIn: unknown): Promise<VoicemailList> {
  const folder = folderIn === undefined || folderIn === '' ? 'INBOX' : parseFolder(folderIn);
  const mailbox = await mailboxOf(extension);
  const counts: Record<Folder, number> = { INBOX: 0, Old: 0 };
  if (!(await voicemailAllowed(role, extension))) return { allowed: false, mailbox, counts, folder, messages: [] };
  for (const f of FOLDERS) counts[f] = [...groupFiles(folderDir(mailbox, f)).values()].filter((g) => g.has('txt')).length;
  return { allowed: true, mailbox, counts, folder, messages: readMessages(mailbox, folder) };
}

/** The playable file of a message (wav first), or a 404. */
export function audioFile(mailbox: string, folder: Folder, id: number): { file: string; contentType: string; filename: string } {
  const dir = folderDir(mailbox, folder);
  const files = groupFiles(dir).get(id);
  const ext = files && PLAYABLE.find((e) => files.has(e));
  if (!files || !ext) throw new HttpError(404, 'Message not found or not playable');
  return { file: path.join(dir, files.get(ext)!), contentType: 'audio/wav', filename: `${stem(id)}-${mailbox}.wav` };
}

/** Give a file or folder the owner of `like`, so Asterisk (running as another user) can still use it. */
function matchOwner(target: string, like: string): void {
  try {
    const st = fs.statSync(like);
    fs.chownSync(target, st.uid, st.gid);
  } catch {
    /* not running as root, or the filesystem refuses: the copy keeps this process's owner */
  }
}

/** Renumber a folder's messages to 0000, 0001, ... keeping their order. */
export function renumber(dir: string): void {
  const groups = groupFiles(dir);
  const nums = [...groups.keys()].sort((a, b) => a - b);
  nums.forEach((from, i) => {
    if (from === i) return;
    for (const [ext, name] of groups.get(from)!) {
      fs.renameSync(path.join(dir, name), path.join(dir, `${stem(i)}.${ext}`));
    }
  });
}

function nextNumber(dir: string): number {
  const nums = [...groupFiles(dir).keys()];
  return nums.length ? Math.max(...nums) + 1 : 0;
}

function requireMessages(dir: string, ids: number[]): Map<number, Map<string, string>> {
  const groups = groupFiles(dir);
  for (const id of ids) if (!groups.has(id)) throw new HttpError(404, 'A selected message no longer exists. Refresh and try again.');
  return groups;
}

export function deleteMessages(mailbox: string, folder: Folder, ids: number[]): number {
  const dir = folderDir(mailbox, folder);
  const groups = requireMessages(dir, ids);
  for (const id of ids) for (const name of groups.get(id)!.values()) fs.rmSync(path.join(dir, name), { force: true });
  renumber(dir);
  return ids.length;
}

/** Move messages between the caller's own folders (INBOX <-> Old). */
export function moveMessages(mailbox: string, folder: Folder, target: Folder, ids: number[]): number {
  if (target === folder) throw new HttpError(400, 'The messages are already in that folder');
  const src = folderDir(mailbox, folder);
  const dst = folderDir(mailbox, target);
  const groups = requireMessages(src, ids);
  fs.mkdirSync(dst, { recursive: true });
  let n = nextNumber(dst);
  for (const id of [...ids].sort((a, b) => a - b)) {
    for (const [ext, name] of groups.get(id)!) fs.renameSync(path.join(src, name), path.join(dst, `${stem(n)}.${ext}`));
    n++;
  }
  renumber(src);
  return ids.length;
}

export interface MailboxChoice {
  mailbox: string;
  name: string;
}

/** Mailboxes a message can be forwarded to: named mailboxes of the context, not the caller's own. */
export async function forwardTargets(mailbox: string): Promise<MailboxChoice[]> {
  const rows = await query(
    'SELECT mailbox, fullname FROM voicemail_conf WHERE context = ? AND fullname != \'\' AND mailbox != ? ORDER BY fullname',
    [voicemailContext(), mailbox],
    'pbx',
  );
  return rows.filter((r) => MAILBOX_RE.test(String(r.mailbox))).map((r) => ({ mailbox: String(r.mailbox), name: String(r.fullname) }));
}

/** Copy messages into another mailbox's INBOX. The target must be a configured mailbox. */
export async function forwardMessages(mailbox: string, folder: Folder, ids: number[], targetIn: unknown): Promise<number> {
  const target = String(targetIn ?? '').trim();
  if (!MAILBOX_RE.test(target) || target === mailbox) throw new HttpError(400, 'Choose another mailbox');
  const known = await queryOne('SELECT mailbox FROM voicemail_conf WHERE mailbox = ? AND context = ?', [target, voicemailContext()], 'pbx');
  if (!known) throw new HttpError(400, 'That mailbox does not exist');
  const src = folderDir(mailbox, folder);
  const groups = requireMessages(src, ids);
  const dst = folderDir(target, 'INBOX');
  if (!fs.existsSync(dst)) {
    fs.mkdirSync(dst, { recursive: true });
    matchOwner(path.join(spoolRoot(), voicemailContext(), target), src);
    matchOwner(dst, src);
  }
  let n = nextNumber(dst);
  for (const id of [...ids].sort((a, b) => a - b)) {
    for (const [ext, name] of groups.get(id)!) {
      const to = path.join(dst, `${stem(n)}.${ext}`);
      fs.copyFileSync(path.join(src, name), to);
      matchOwner(to, path.join(src, name));
    }
    n++;
  }
  return ids.length;
}
