/**
 * Digium D series (D40, D50, D62, D65, D70...): res_digium_phone profiles.
 *
 *   /var/lib/asterisk/phoneprov/phone_<line 1 ext>.cfg   the phone and its lines
 *   /var/lib/asterisk/phoneprov/ringtones.cfg            shared, rewritten on every run
 *   /etc/asterisk/res_digium_phone.conf                  gets an #include for the profile
 *
 * Ported from PhoneManager's EditAssocConfigs (digium branch).
 */

import type { GenResult, PhoneContext, VendorGenerator } from './types';
import { DIGIUM_ASSET_DIR, PHONEPROV_DIR, distinctLines, emptyResult, has, parseCallerId, primaryLine } from './util';

export function generateDigium(ctx: PhoneContext): GenResult {
  const result = emptyResult();
  const lines = distinctLines(ctx.lines);
  const first = primaryLine(lines);
  if (!first) return result;

  const macNc = ctx.mac.replace(/:/g, '');
  const model = ctx.code.toLowerCase();
  const logo = `${model}-${ctx.assetExists(`${DIGIUM_ASSET_DIR}/${model}-${first.cdr}.png`) ? first.cdr : 'logo'}`;
  const network = ctx.company && /remote/i.test(ctx.company.company) ? 'NSSExtInfo' : 'NSSInfo';

  let out = '';
  out += `[${macNc}](timeInfo,parkInfo,contactInfo,${network},globalRingtones,alertInfo,LCDNoDim,${logo})\n`;
  out += 'type=phone\n';
  out += `mac=${macNc}\n`;
  out += `firmware=${model}\n`;
  for (const f of ctx.features) {
    const on = f.value === 'on';
    if (has(f.feature, 'blf')) {
      if (on) out += `contact=${first.ext}.xml\nblf_items=${first.ext}.xml\n`;
    } else if (has(f.feature, 'otr')) {
      out += `record_own_calls=${on ? 'yes' : 'no'}\n`;
    } else if (has(f.feature, 'callwait')) {
      out += `call_waiting_tone=${on ? 'yes' : 'no'}\n`;
    } else if (has(f.feature, 'sendtovm')) {
      out += `send_to_vm=${on && first.mailbox !== '' ? 'yes' : 'no'}\n`;
    } else if (has(f.feature, 'missedcalls')) {
      out += `display_mc_notification=${on ? 'yes' : 'no'}\n`;
    } else if (has(f.feature, 'expansion')) {
      if (on) out += 'expansion_enabled=yes\n';
    }
  }
  out += `active_ringtone=${ctx.ringtone}\n`;
  for (const l of lines) out += `line=${l.ext}\n`;
  out += '\n';
  for (const l of lines) {
    const name = parseCallerId(l.callerid);
    // PhoneManager split on the first space: "Front Desk" -> Front / Desk.
    const m = /([^ ]+) ([^$]+)/i.exec(name.name);
    const firstName = m ? m[1] : name.name;
    const lastName = m ? m[2] : '';
    out += `[${l.ext}](digitmapInfo,contextInfo,registrationInfo)\n`;
    out += 'type=line\n';
    out += `first_name=${firstName}\n`;
    out += `last_name=${lastName}\n`;
    out += `line_label=${name.num}\n`;
    out += `mailbox=${l.mailbox}\n`;
    out += `secret=${l.secret}\n\n`;
  }

  const profile = `${PHONEPROV_DIR}/phone_${first.ext}.cfg`;
  result.files.push({ path: profile, content: out });
  result.files.push({ path: `${PHONEPROV_DIR}/ringtones.cfg`, content: ringtonesFile(ctx) });
  result.includeAdd.push(profile);
  return result;
}

/**
 * ringtones.cfg. PhoneManager compared each custom ringtone's MAC with the phone using a pattern
 * that can never match, so it never read a row's own name or file: every row came out as the
 * phone's own ringtone with an empty filename. That is reproduced here exactly, so a phone's files
 * do not change when it moves from PhoneManager to OpDesk. With no custom ringtones the file is
 * empty, as before.
 */
function ringtonesFile(ctx: PhoneContext): string {
  let out = '';
  for (let i = 0; i < ctx.customRingtones.length; i++) {
    out += `[${ctx.ringtone}]\ntype=ringtone\nalias=${ctx.ringtone}\nfilename=\n\n`;
  }
  return out;
}

export const digiumGenerator: VendorGenerator = {
  id: 'digium',
  matches: (type) => /digium$/i.test(type),
  generate: generateDigium,
};
