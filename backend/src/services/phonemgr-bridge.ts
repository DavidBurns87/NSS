/**
 * Phone file generation, delegated to the PhoneManager PHP that already knows every phone
 * model (Adtran, Polycom, Aastra, Digium, Cisco: /tftpboot, phoneprov, res_digium_phone.conf).
 *
 * Provisioning writes the database itself and then asks this bridge to rebuild the files for
 * one phone. The bridge runs PhoneManager's own CreatePhoneConfigs() / EditAssocConfigs()
 * from the command line (no web server, no session). It never receives anything but a MAC
 * address that has passed the strict format check below, and it runs argv directly with no
 * shell.
 *
 *   PHONEMGR_DIR   where PhoneManager lives (default /var/www/html/PhoneManager)
 *   PHONEMGR_PHP   the php binary (default `php`)
 */

import * as fs from 'fs';
import * as path from 'path';
import { env } from '../core/config';
import { getLogger } from '../core/logger';
import { subprocessRun, SubprocessTimeoutError } from './dialplan';

const log = getLogger('services.phonemgr_bridge');

/** The MAC PhoneManager stores for an extension with no phone. */
export const NO_MAC = 'XX:XX:XX:XX:XX:XX';

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

// PhoneManager's files open with the short tag `<?`, which the CLI's php.ini may not enable.
const PHP_CODE = 'chdir($argv[1]); include_once "./PhoneConfigs.php"; CreatePhoneConfigs($argv[2]); EditAssocConfigs($argv[2]);';
// Linking or unlinking an extension only changes which lines the phone has, which is all
// PhoneManager's SubmitAssociation / DeleteAssociation rebuild (EditAssocConfigs).
const PHP_CODE_ASSOC = 'chdir($argv[1]); include_once "./PhoneConfigs.php"; EditAssocConfigs($argv[2]);';

export interface BridgeResult {
  /** false when nothing was attempted or the PHP failed; the database change itself stands. */
  ok: boolean;
  /** True when there was no phone to rebuild (no MAC), so nothing ran. */
  skipped: boolean;
  message: string;
}

export function phonemgrDir(): string {
  return env('PHONEMGR_DIR', '/var/www/html/PhoneManager');
}

/** Lower-case, colon-separated MAC, or null when `mac` is not one. */
export function normalizeMac(mac: unknown): string | null {
  if (typeof mac !== 'string') return null;
  const m = mac.trim().toLowerCase();
  return MAC_RE.test(m) ? m : null;
}

/** Rebuild the provisioning files for one phone. Never throws: the caller reports the message. */
export async function regeneratePhoneFiles(mac: string | null | undefined, opts: { assocOnly?: boolean } = {}): Promise<BridgeResult> {
  const normalized = normalizeMac(mac);
  if (!normalized || normalized === NO_MAC.toLowerCase()) {
    return { ok: true, skipped: true, message: 'No phone is associated, so there are no files to rebuild.' };
  }
  const dir = phonemgrDir();
  if (!fs.existsSync(path.join(dir, 'PhoneConfigs.php'))) {
    const message = `PhoneManager was not found at ${dir} (set PHONEMGR_DIR); the phone files were not rebuilt.`;
    log.warning(message);
    return { ok: false, skipped: false, message };
  }
  try {
    const r = await subprocessRun(
      [env('PHONEMGR_PHP', 'php'), '-d', 'short_open_tag=1', '-d', 'display_errors=stderr', '-r', opts.assocOnly ? PHP_CODE_ASSOC : PHP_CODE, '--', dir, normalized],
      { timeout: 60 },
    );
    const out = `${r.stderr}\n${r.stdout}`;
    if (r.returncode !== 0 || /(Fatal error|Parse error|Uncaught)/i.test(out)) {
      const detail = out.trim().split('\n').find((l) => /error|exception/i.test(l)) || `exit code ${r.returncode}`;
      log.warning('PhoneManager file generation failed for %s: %s', normalized, detail);
      return { ok: false, skipped: false, message: `The database was updated, but the phone files were not rebuilt: ${detail.slice(0, 300)}` };
    }
    return { ok: true, skipped: false, message: `Phone files rebuilt for ${normalized}.` };
  } catch (e) {
    const message =
      e instanceof SubprocessTimeoutError
        ? 'The database was updated, but rebuilding the phone files timed out.'
        : (e as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'The database was updated, but PHP was not found (set PHONEMGR_PHP); the phone files were not rebuilt.'
          : `The database was updated, but the phone files were not rebuilt: ${String(e).slice(0, 300)}`;
    log.warning('%s', message);
    return { ok: false, skipped: false, message };
  }
}

const PROVISION_DIR = '/var/lib/asterisk/phoneprov';
const DIGIUM_CONF = '/etc/asterisk/res_digium_phone.conf';

/**
 * Remove a deleted extension's Digium phone profile (phoneprov/phone_<ext>.cfg and its line in
 * res_digium_phone.conf). `ext` must be digits only. Best effort: returns what could not be done.
 */
export async function removeDigiumProfile(ext: string): Promise<string[]> {
  const problems: string[] = [];
  if (!/^\d{1,11}$/.test(ext)) return ['invalid extension'];
  try {
    await fs.promises.unlink(path.join(PROVISION_DIR, `phone_${ext}.cfg`));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`phone_${ext}.cfg: ${(e as Error).message}`);
  }
  try {
    const text = await fs.promises.readFile(DIGIUM_CONF, 'utf8');
    // Match the exact file name: "1001.cfg" must not remove the line for "21001.cfg".
    const re = new RegExp(`(^|[^0-9])${ext}\\.cfg`);
    const kept = text.split('\n').filter((line) => !re.test(line));
    if (kept.length !== text.split('\n').length) {
      const tmp = `${DIGIUM_CONF}.opdesk-${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, kept.join('\n'));
      await fs.promises.rename(tmp, DIGIUM_CONF);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`res_digium_phone.conf: ${(e as Error).message}`);
  }
  return problems;
}

const TFTP_DIR = '/tftpboot';

/**
 * Remove a deleted phone's provisioning files, the same set PhoneManager's DeletePhone removes:
 * /tftpboot/*_<mac without colons>.* (MAC in lower case, as stored). Best effort: returns what
 * could not be done.
 */
export async function removeTftpFiles(mac: string): Promise<string[]> {
  const normalized = normalizeMac(mac);
  if (!normalized) return ['invalid MAC address'];
  // normalized is validated hex, so it is safe inside a regular expression.
  const re = new RegExp(`^[^/]+_${normalized.replace(/:/g, '')}\\.[^/]+$`);
  const problems: string[] = [];
  let names: string[];
  try {
    names = await fs.promises.readdir(TFTP_DIR);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return [`${TFTP_DIR}: ${(e as Error).message}`];
  }
  for (const name of names) {
    if (!re.test(name)) continue;
    try {
      await fs.promises.unlink(path.join(TFTP_DIR, name));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`${name}: ${(e as Error).message}`);
    }
  }
  return problems;
}
