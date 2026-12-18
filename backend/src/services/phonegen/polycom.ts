/**
 * Polycom: /home/polycom/<mac>.cfg (the boot file listing the others), features_<mac>.cfg and
 * phone_<mac>.cfg (registrations, voicemail subscriptions, time zone and the handset passwords).
 *
 * Ported from PhoneManager's CreatePhoneConfigs and EditAssocConfigs (polycom branches). The
 * handset passwords are not in the source: they come from POLYCOM_ADMIN_PASSWORD and
 * POLYCOM_USER_PASSWORD, and without them phone_<mac>.cfg is not written, because a phone would
 * otherwise be given an empty password.
 */

import type { GenResult, PhoneContext, VendorGenerator } from './types';
import { POLYCOM_DIR, emptyResult, parseCallerId, phpNumber } from './util';

export function generatePolycom(ctx: PhoneContext): GenResult {
  const result = emptyResult();
  const macNc = ctx.mac.replace(/:/g, '');
  const code = ctx.code;

  const appNoExt = code.replace(/.ld/gi, '');
  const configFiles = /3.2/i.test(code)
    ? `polycom-device.cfg,features_${macNc}.cfg,phone_${macNc}.cfg,${appNoExt}.cfg`
    : `polycom-device.cfg,features_${macNc}.cfg,phone_${macNc}.cfg,${appNoExt}-sip.cfg,${appNoExt}-interop.cfg,${appNoExt}-site.cfg`;
  result.files.push({
    path: `${POLYCOM_DIR}/${macNc}.cfg`,
    content: `<APPLICATION APP_FILE_PATH="${code}" CONFIG_FILES="${configFiles}" MISC_FILES="" LOG_FILE_DIRECTORY="logs/" OVERRIDES_DIRECTORY="overrides/" CONTACTS_DIRECTORY="contacts/"/>`,
  });

  // Exact, case-sensitive names, as PhoneManager compared them.
  let features = '';
  for (const f of ctx.features) {
    const on = f.value === 'on';
    const n = on ? '1' : '0';
    switch (f.feature) {
      case 'VMDirect':
        features += `<up up.oneTouchVoiceMail="${n}"></up>\n`;
        break;
      case 'MWChirp':
        features += `<se se.stutterOnVoiceMail="${n}"></se>\n`;
        if (!on) {
          features += /3.2.7/i.test(code)
            ? '<MESSAGE_WAITING se.pat.misc.1.name="message waiting" se.pat.misc.1.inst.1.type="silence" se.pat.misc.1.inst.1.value="1" se.pat.misc.1.inst.2.type="silence" se.pat.misc.1.inst.2.value="2" se.pat.misc.1.inst.3.type="silence" se.pat.misc.1.inst.3.value="1" />\n'
            : '<se.pat.misc.messageWaiting.inst se.pat.misc.messageWaiting.inst.1.value="0" se.pat.misc.messageWaiting.inst.2.value="0" se.pat.misc.messageWaiting.inst.3.value="0" />\n';
        }
        break;
      case 'MissedCalls':
        features += `<feature.callListMissed feature.callListMissed.enabled="${n}"></feature.callListMissed>\n`;
        break;
      case 'FwdKey':
        features += `<divert.fwd divert.fwd.1.enabled="${n}" divert.fwd.2.enabled="${n}"></divert.fwd>\n`;
        break;
      case 'ICOM':
        features += on
          ? '<voIpProt.SIP.alertInfo voIpProt.SIP.alertInfo.1.class="ringAutoAnswer" voIpProt.SIP.alertInfo.1.value="alert-autoanswer"></voIpProt.SIP.alertInfo>\n'
          : '<voIpProt.SIP.alertInfo voIpProt.SIP.alertInfo.1.class="default" voIpProt.SIP.alertInfo.1.value=""></voIpProt.SIP.alertInfo>\n';
        break;
      case 'BLF':
        // The PHP never closed this element; the phones accept it as it is.
        features += `<feature.presence feature.presence.enabled="${n}">\n`;
        break;
      default:
        break;
    }
  }
  result.files.push({ path: `${POLYCOM_DIR}/features_${macNc}.cfg`, content: features });

  if (ctx.lines.length === 0) return result;

  const { polycomAdminPassword: adminPw, polycomUserPassword: userPw } = ctx.settings;
  if (!adminPw || !userPw) {
    result.warnings.push('POLYCOM_ADMIN_PASSWORD and POLYCOM_USER_PASSWORD are not set in .env, so phone_' + macNc + '.cfg was not written.');
    return result;
  }
  const count = ctx.lines.length;
  let regs = '<reg ';
  let mwis = '<msg msg.bypassInstantMessage="0">\n\t<mwi ';
  for (const l of ctx.lines) {
    const num = parseCallerId(l.callerid).num;
    regs += `reg.${l.line}.address="${l.ext}" reg.${l.line}.label="${num}" reg.${l.line}.auth.userId="${l.ext}" reg.${l.line}.auth.password="${l.secret}" `;
    mwis +=
      l.mailbox === ''
        ? `msg.mwi.${l.line}.subscribe="" msg.mwi.${l.line}.callBackMode="disabled" msg.mwi.${l.line}.callBack="0900" `
        : `msg.mwi.${l.line}.subscribe="1" msg.mwi.${l.line}.callBackMode="contact" msg.mwi.${l.line}.callBack="0900" `;
    // With one line the key can hold two calls on two keys; with several, one key each.
    regs += `reg.${l.line}.lineKeys="${count > 1 ? 1 : 2}" reg.${l.line}.callsPerLineKey="2" `;
  }
  regs += '/>\n';
  mwis += '/>\n</msg>\n';
  const out =
    regs +
    mwis +
    `<SNTP tcpIpApp.sntp.gmtOffset="${phpNumber(ctx.gmt * 3600)}"/>\n` +
    `<APPLICATION device.set="1" device.auth.localAdminPassword.set="1" device.auth.localAdminPassword="${adminPw}" device.auth.localUserPassword.set="1" device.auth.localUserPassword="${userPw}"/>`;
  result.files.push({ path: `${POLYCOM_DIR}/phone_${macNc}.cfg`, content: out });
  return result;
}

export const polycomGenerator: VendorGenerator = {
  id: 'polycom',
  // PhoneManager compared the whole type here, not a pattern.
  matches: (type) => type === 'polycom',
  generate: generatePolycom,
};
