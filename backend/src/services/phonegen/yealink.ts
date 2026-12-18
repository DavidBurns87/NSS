/**
 * Yealink: /tftpboot/<mac>.boot (includes yealink-common.cfg and the phone's file) and
 * /tftpboot/<mac>.cfg (one account per line, then the feature switches).
 *
 * Ported from PhoneManager's EditAssocConfigs (yealink branch).
 */

import type { GenResult, PhoneContext, VendorGenerator } from './types';
import { TFTP_DIR, distinctLines, emptyResult, has, parseCallerId } from './util';

export function generateYealink(ctx: PhoneContext): GenResult {
  const result = emptyResult();
  const lines = distinctLines(ctx.lines);
  if (lines.length === 0) return result;

  const macNc = ctx.mac.replace(/:/g, '');
  result.files.push({
    path: `${TFTP_DIR}/${macNc}.boot`,
    content:
      '#!version:1.0.0.1\n' +
      '## The header above must appear as-is in the first line\n' +
      'include:config <yealink-common.cfg>\n' +
      `include:config <${macNc}.cfg>\n`,
  });

  let out = '';
  for (const l of lines) {
    // The version header is repeated for every account; the phones accept it, so it stays.
    out += '#!version:1.0.0.1\n';
    out += `account.${l.line}.enable=1\n`;
    out += `account.${l.line}.label=${l.ext}\n`;
    out += `account.${l.line}.display_name=${parseCallerId(l.callerid).name}\n`;
    out += `account.${l.line}.auth_name=${l.ext}\n`;
    out += `account.${l.line}.user_name=${l.ext}\n`;
    out += `account.${l.line}.password=${l.secret}\n`;
  }
  const flag = (on: boolean): string => (on ? '1' : '0');
  for (const f of ctx.features) {
    const on = f.value === 'on';
    if (has(f.feature, 'dnd')) {
      out += `features.dnd.allow=${flag(on)}\n`;
    } else if (has(f.feature, 'fwdkey')) {
      out += `features.fwd.allow=${flag(on)}\n`;
    } else if (has(f.feature, 'missedcalls')) {
      out += `account.1.missed_calllog=${flag(on)}\n`;
    } else if (has(f.feature, 'mwchirp')) {
      out += `features.voice_mail_tone_enable=${flag(on)}\n`;
    } else if (has(f.feature, 'callwait')) {
      out += `call_waiting.enable=${flag(on)}\n`;
    } else if (has(f.feature, 'menulock')) {
      out += `phone_setting.phone_lock.enable=${flag(on)}\n`;
      out += 'phone_setting.phone_lock.lock_key_type=2\n';
    }
  }
  result.files.push({ path: `${TFTP_DIR}/${macNc}.cfg`, content: out });
  return result;
}

export const yealinkGenerator: VendorGenerator = {
  id: 'yealink',
  matches: (type) => /yealink/i.test(type),
  generate: generateYealink,
};
