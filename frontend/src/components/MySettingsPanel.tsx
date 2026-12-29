import { useCallback, useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Save, Settings2, Trash2, Voicemail, PhoneForwarded, Phone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api, messageOf } from '../lib/api';
import { Alert, Card, FormField, Loading, Page, Toggle } from './ui';
import '../styles/selfservice.css';

interface FindmeNumber { number: string; rings: number; order: number; active: boolean }

interface MySettings {
  extension: string;
  mailbox: string;
  privileges: Record<string, boolean>;
  phone: { rings: number; forward: string; oncall: string; oncall_available: boolean; moh: boolean };
  voicemail: {
    configured: boolean; has_password: boolean; email: string; pager: string;
    attach: boolean; envelope: boolean; saycid: boolean; operator: boolean; opexten: string; review: boolean; delete: boolean;
    caller_ids: string[];
  };
  findme: { enabled: boolean; numbers: FindmeNumber[] };
}

const digits = (s: string) => s.replace(/[^\d-]/g, '');

/**
 * My Settings: the signed-in user's own phone and voicemail preferences (rings, forwarding,
 * on-call number, hold music, voicemail options and extra caller IDs, Find me / Follow me).
 * What each extension may change is set by an administrator (Provisioning → panel permissions);
 * anything outside that is shown but locked.
 */
export function MySettingsPanel() {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<MySettings | null>(null);
  const [draft, setDraft] = useState<MySettings | null>(null);
  const [password, setPassword] = useState('');
  const [newCid, setNewCid] = useState('');
  const [newFm, setNewFm] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const s = await api<MySettings>('/api/me/settings');
      setSaved(s);
      setDraft(structuredClone(s));
      setPassword('');
    } catch (e) {
      setError(messageOf(e, t('mySettings.loadError', 'Could not load your settings.')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  if (!draft || !saved) {
    return (
      <Page icon={Settings2} title={t('nav.mySettings', 'My Settings')}>
        {error && <Alert tone="error">{error}</Alert>}
        {loading && <Loading label={t('mySettings.loading', 'Loading your settings')} />}
      </Page>
    );
  }

  const can = (p: string) => !!draft.privileges[p];
  const locked = t('mySettings.locked', 'Set by your administrator');
  const hint = (p: string) => (can(p) ? undefined : locked);
  const setPhone = (patch: Partial<MySettings['phone']>) => setDraft({ ...draft, phone: { ...draft.phone, ...patch } });
  const setVm = (patch: Partial<MySettings['voicemail']>) => setDraft({ ...draft, voicemail: { ...draft.voicemail, ...patch } });
  const setFm = (patch: Partial<MySettings['findme']>) => setDraft({ ...draft, findme: { ...draft.findme, ...patch } });
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved) || password !== '';

  const addCid = () => {
    const v = digits(newCid).replace(/-/g, '');
    if (!v || draft.voicemail.caller_ids.includes(v)) { setNewCid(''); return; }
    setVm({ caller_ids: [...draft.voicemail.caller_ids, v] });
    setNewCid('');
  };
  const addFm = () => {
    const v = digits(newFm).replace(/-/g, '');
    if (!v || draft.findme.numbers.some((n) => n.number === v)) { setNewFm(''); return; }
    setFm({ numbers: [...draft.findme.numbers, { number: v, rings: 3, order: draft.findme.numbers.length + 1, active: true }] });
    setNewFm('');
  };
  const moveFm = (i: number, by: -1 | 1) => {
    const list = [...draft.findme.numbers];
    const j = i + by;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    setFm({ numbers: list.map((n, k) => ({ ...n, order: k + 1 })) });
  };
  const patchFm = (i: number, patch: Partial<FindmeNumber>) =>
    setFm({ numbers: draft.findme.numbers.map((n, k) => (k === i ? { ...n, ...patch } : n)) });

  const save = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const v = draft.voicemail;
      const next = await api<MySettings>('/api/me/settings', {
        method: 'PUT',
        body: {
          phone: { rings: draft.phone.rings, forward: draft.phone.forward, oncall: draft.phone.oncall, moh: draft.phone.moh },
          voicemail: {
            ...(password ? { password } : {}),
            email: v.email, pager: v.pager, attach: v.attach, envelope: v.envelope, saycid: v.saycid,
            operator: v.operator, opexten: v.opexten, review: v.review, delete: v.delete, caller_ids: v.caller_ids,
          },
          findme: { enabled: draft.findme.enabled, numbers: draft.findme.numbers },
        },
      });
      setSaved(next);
      setDraft(structuredClone(next));
      setPassword('');
      setNotice(t('mySettings.saved', 'Your settings were saved.'));
    } catch (e) {
      setError(messageOf(e, t('mySettings.saveError', 'Could not save your settings.')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Page
      icon={Settings2}
      title={t('nav.mySettings', 'My Settings')}
      actions={
        <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving || !dirty}>
          <Save size={14} /> {saving ? t('common.saving', 'Saving…') : t('common.save', 'Save')}
        </button>
      }
    >
      {error && <Alert tone="error" onDismiss={() => setError(null)}>{error}</Alert>}
      {notice && <Alert tone="success" onDismiss={() => setNotice(null)}>{notice}</Alert>}

      <div className="ss-grid">
        <div className="ss-stack">
          <Card icon={Phone} title={t('mySettings.phone', 'Phone')} description={t('mySettings.phoneDesc', 'How calls to extension {{ext}} are handled.', { ext: draft.extension })}>
            <FormField label={t('mySettings.rings', 'Rings')} hint={hint('SET_rings') ?? t('mySettings.ringsHint', 'Rings before the call goes to voicemail.')} htmlFor="ms-rings">
              <input id="ms-rings" type="number" min={1} max={20} className="form-input" disabled={!can('SET_rings')} value={draft.phone.rings}
                onChange={(e) => setPhone({ rings: Number(e.target.value) })} />
            </FormField>
            <FormField label={t('mySettings.forward', 'Forwarding number')} hint={hint('SET_fwd') ?? t('mySettings.forwardHint', 'Inbound calls are forwarded to this number. Leave empty for none.')} htmlFor="ms-fwd">
              <input id="ms-fwd" type="tel" dir="ltr" maxLength={15} className="form-input" disabled={!can('SET_fwd')} value={draft.phone.forward}
                onChange={(e) => setPhone({ forward: digits(e.target.value) })} />
            </FormField>
            {draft.phone.oncall_available && (
              <FormField label={t('mySettings.oncall', 'On-call number')} hint={t('mySettings.oncallHint', 'Where on-call calls reach you. Leave empty for none.')} htmlFor="ms-oncall">
                <input id="ms-oncall" type="tel" dir="ltr" maxLength={15} className="form-input" value={draft.phone.oncall}
                  onChange={(e) => setPhone({ oncall: digits(e.target.value) })} />
              </FormField>
            )}
            <Toggle
              checked={draft.phone.moh}
              onChange={(v) => setPhone({ moh: v })}
              disabled={!can('SET_moh')}
              label={t('mySettings.moh', 'Music on hold')}
              description={hint('SET_moh') ?? t('mySettings.mohDesc', 'The other party hears music when you put them on hold.')}
            />
          </Card>

          <Card
            icon={PhoneForwarded}
            title={t('mySettings.findme', 'Find me / Follow me')}
            description={t('mySettings.findmeDesc', 'Ring other numbers, in order, when your phone is not answered.')}
            actions={<Toggle checked={draft.findme.enabled} onChange={(v) => setFm({ enabled: v })} disabled={!can('SET_findme')} label={t('mySettings.findmeOn', 'Enabled')} />}
          >
            {!can('SET_findme') && <p className="ss-lock">{locked}</p>}
            <div className="ss-list">
              {draft.findme.numbers.length === 0 && <p className="u-muted">{t('mySettings.findmeNone', 'No numbers yet.')}</p>}
              {draft.findme.numbers.map((n, i) => (
                <div className="ss-item" key={n.number}>
                  <span className="ss-item-main u-mono" dir="ltr">{n.number}</span>
                  <label className="u-row u-gap-1">
                    <span className="u-muted">{t('mySettings.findmeRings', 'Rings')}</span>
                    <input type="number" min={1} max={20} className="form-input" disabled={!can('SET_findme')} value={n.rings}
                      onChange={(e) => patchFm(i, { rings: Number(e.target.value) })} aria-label={t('mySettings.findmeRingsFor', { number: n.number, defaultValue: 'Rings for {{number}}' })} />
                  </label>
                  <Toggle checked={n.active} onChange={(v) => patchFm(i, { active: v })} disabled={!can('SET_findme')} label={t('mySettings.findmeActive', 'Active')} />
                  <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={!can('SET_findme') || i === 0} onClick={() => moveFm(i, -1)} aria-label={t('mySettings.moveUp', 'Move up')}><ArrowUp size={14} /></button>
                  <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={!can('SET_findme') || i === draft.findme.numbers.length - 1} onClick={() => moveFm(i, 1)} aria-label={t('mySettings.moveDown', 'Move down')}><ArrowDown size={14} /></button>
                  <button type="button" className="btn btn-ghost btn-sm btn-icon btn-danger" disabled={!can('SET_findme')}
                    onClick={() => setFm({ numbers: draft.findme.numbers.filter((_, k) => k !== i).map((x, k) => ({ ...x, order: k + 1 })) })}
                    aria-label={t('mySettings.remove', { number: n.number, defaultValue: 'Remove {{number}}' })}><Trash2 size={14} /></button>
                </div>
              ))}
            </div>
            <div className="ss-add">
              <FormField label={t('mySettings.findmeAdd', 'Add a number')} htmlFor="ms-fm-add">
                <input id="ms-fm-add" type="tel" dir="ltr" maxLength={15} className="form-input" disabled={!can('SET_findme')} value={newFm}
                  onChange={(e) => setNewFm(digits(e.target.value))} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addFm(); } }} />
              </FormField>
              <button type="button" className="btn" disabled={!can('SET_findme') || !newFm} onClick={addFm}><Plus size={14} /> {t('common.add', 'Add')}</button>
            </div>
          </Card>
        </div>

        <Card icon={Voicemail} title={t('mySettings.voicemail', 'Voicemail')} description={t('mySettings.voicemailDesc', 'Mailbox {{box}}.', { box: draft.mailbox })}>
          {!draft.voicemail.configured && <Alert tone="warning">{t('mySettings.noVoicemail', 'Your extension has no voicemail box.')}</Alert>}
          <FormField label={t('mySettings.vmPassword', 'Voicemail password')} hint={t('mySettings.vmPasswordHint', 'Digits only, 4 to 10. Leave empty to keep the current one.')} htmlFor="ms-vmpw">
            <input id="ms-vmpw" type="password" inputMode="numeric" autoComplete="new-password" maxLength={10} className="form-input" disabled={!draft.voicemail.configured}
              value={password} placeholder={draft.voicemail.has_password ? '••••' : ''} onChange={(e) => setPassword(e.target.value.replace(/\D/g, ''))} />
          </FormField>
          <FormField label={t('mySettings.vmEmail', 'Email notification')} hint={hint('VM_email') ?? t('mySettings.vmEmailHint', 'Where new voicemail notices are sent.')} htmlFor="ms-vmemail">
            <input id="ms-vmemail" type="email" dir="ltr" maxLength={100} className="form-input" disabled={!can('VM_email') || !draft.voicemail.configured} value={draft.voicemail.email}
              onChange={(e) => setVm({ email: e.target.value })} />
          </FormField>
          <FormField label={t('mySettings.vmPager', 'Pager email')} hint={t('mySettings.vmPagerHint', 'A second address for a short notice, if you use one.')} htmlFor="ms-vmpager">
            <input id="ms-vmpager" type="email" dir="ltr" maxLength={100} className="form-input" disabled={!draft.voicemail.configured} value={draft.voicemail.pager}
              onChange={(e) => setVm({ pager: e.target.value })} />
          </FormField>

          <div className="ss-stack">
          {([
            ['attach', 'VM_attach', t('mySettings.vmAttach', 'Attach to email'), t('mySettings.vmAttachDesc', 'Attach the message to the email notice.')],
            ['envelope', 'VM_envelope', t('mySettings.vmEnvelope', 'Play envelope'), t('mySettings.vmEnvelopeDesc', 'Say the date and time before each message.')],
            ['saycid', 'VM_saycid', t('mySettings.vmSayCid', 'Say caller ID'), t('mySettings.vmSayCidDesc', 'Say who called before each message.')],
            ['review', 'VM_review', t('mySettings.vmReview', 'Review option'), t('mySettings.vmReviewDesc', 'Let callers listen to and re-record before sending.')],
            ['delete', 'VM_delete', t('mySettings.vmDelete', 'Delete after email'), t('mySettings.vmDeleteDesc', 'Remove the message from the server once it is emailed.')],
          ] as const).map(([key, priv, label, desc]) => (
            <Toggle key={key} checked={draft.voicemail[key]} onChange={(v) => setVm({ [key]: v })}
              disabled={!can(priv) || !draft.voicemail.configured} label={label} description={hint(priv) ?? desc} />
          ))}
          <Toggle checked={draft.voicemail.operator} onChange={(v) => setVm({ operator: v })} disabled={!can('VM_operator') || !draft.voicemail.configured}
            label={t('mySettings.vmOperator', 'Operator option')} description={hint('VM_operator') ?? t('mySettings.vmOperatorDesc', 'Let callers press 0 to reach an operator.')} />
          </div>
          {draft.voicemail.operator && (
            <FormField label={t('mySettings.vmOpExten', 'Operator extension')} hint={t('mySettings.vmOpExtenHint', 'Where callers go when they press 0.')} htmlFor="ms-opexten">
              <input id="ms-opexten" inputMode="numeric" dir="ltr" maxLength={4} className="form-input" disabled={!can('VM_operator')} value={draft.voicemail.opexten === 'XXXX' ? '' : draft.voicemail.opexten}
                onChange={(e) => setVm({ opexten: e.target.value.replace(/\D/g, '') })} />
            </FormField>
          )}

          <h3 className="up-form-divider">{t('mySettings.vmCids', 'Voicemail caller IDs')}</h3>
          <p className="ss-lock">{hint('VM_vmcid') ?? t('mySettings.vmCidsDesc', 'Calls from these numbers go straight to your voicemail menu.')}</p>
          <div className="ss-list">
            {draft.voicemail.caller_ids.map((c) => (
              <div className="ss-item" key={c}>
                <span className="ss-item-main u-mono" dir="ltr">{c}</span>
                <button type="button" className="btn btn-ghost btn-sm btn-icon btn-danger" disabled={!can('VM_vmcid')}
                  onClick={() => setVm({ caller_ids: draft.voicemail.caller_ids.filter((x) => x !== c) })}
                  aria-label={t('mySettings.remove', { number: c, defaultValue: 'Remove {{number}}' })}><Trash2 size={14} /></button>
              </div>
            ))}
          </div>
          <div className="ss-add">
            <FormField label={t('mySettings.vmCidAdd', 'Add a caller ID')} htmlFor="ms-cid-add">
              <input id="ms-cid-add" type="tel" dir="ltr" maxLength={15} className="form-input" disabled={!can('VM_vmcid')} value={newCid}
                onChange={(e) => setNewCid(digits(e.target.value))} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCid(); } }} />
            </FormField>
            <button type="button" className="btn" disabled={!can('VM_vmcid') || !newCid} onClick={addCid}><Plus size={14} /> {t('common.add', 'Add')}</button>
          </div>
        </Card>
      </div>
    </Page>
  );
}
