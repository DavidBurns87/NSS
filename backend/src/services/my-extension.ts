/**
 * What the self-service pages (Work → Voicemail, My Settings) share: the caller's own mailbox
 * and the per-extension panel permissions in gui_privs.
 */

import { env } from '../core/config';
import { HttpError } from '../api/http-error';
import { queryOne } from '../db/pool';
import { GUI_PRIVS } from './provisioning';

export type GuiPriv = (typeof GUI_PRIVS)[number];

const EXT_RE = /^\d{3,4}$/;
const MAILBOX_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** The voicemail context mailboxes live in (voicemail_conf.context). */
export function voicemailContext(): string {
  const c = env('VOICEMAIL_CONTEXT', 'default').trim() || 'default';
  return /^[A-Za-z0-9_-]{1,40}$/.test(c) ? c : 'default';
}

/** The caller's extension, or a 400 for a user who has none. */
export function ownExtension(extension: string | null): string {
  const ext = String(extension ?? '').trim();
  if (!ext) throw new HttpError(400, 'You have no extension');
  if (!EXT_RE.test(ext)) throw new HttpError(400, 'Your extension cannot use these pages');
  return ext;
}

/** The caller's mailbox: the endpoint's mailbox if it names one, else the extension. Never from a request. */
export async function mailboxOf(extension: string | null): Promise<string> {
  const ext = ownExtension(extension);
  const ep = await queryOne('SELECT mailboxes FROM ps_endpoints WHERE id = ?', [ext], 'pbx').catch(() => null);
  const mb = ep?.mailboxes ? String(ep.mailboxes).split('@')[0].trim() : ext;
  if (!MAILBOX_RE.test(mb)) throw new HttpError(400, 'Your extension has no voicemail');
  return mb;
}

/**
 * One panel permission for an extension: its own gui_privs row, else the `default` row (as
 * PhoneManager did), else off. The column name comes from the GUI_PRIVS allowlist.
 */
export async function getGuiPriv(ext: string, priv: GuiPriv): Promise<boolean> {
  return (await getGuiPrivs(ext))[priv];
}

export async function getGuiPrivs(ext: string): Promise<Record<GuiPriv, boolean>> {
  let row = await queryOne('SELECT * FROM gui_privs WHERE extension = ?', [ext], 'pbx').catch(() => null);
  if (!row) row = await queryOne('SELECT * FROM gui_privs WHERE extension = \'default\'', [], 'pbx').catch(() => null);
  const out = {} as Record<GuiPriv, boolean>;
  for (const k of GUI_PRIVS) out[k] = row ? String(row[k]) === '1' : false;
  return out;
}
