import { useCallback, useEffect, useMemo, useState } from 'react';
import { Cable, KeyRound, Loader2, Pencil, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api, messageOf } from '../lib/api';
import {
  Alert, Badge, Checkbox, Dropdown, EmptyState, FormField, FormRow, FormSection, AdvancedSection,
  Loading, Modal, Page, SearchInput, Table, Toggle, Toolbar, useConfirm,
} from './ui';

/** The server's mask for a stored secret: sent back unchanged it means "leave it alone". */
const MASK = '********';

interface ExtensionRow {
  ext: string;
  name: string;
  cid_number: string;
  cdr: string | null;
  company: string | null;
  dialplan: string | null;
  mac: string | null;
  line: number;
  ringgroup: string | null;
  directory: boolean;
  record: boolean;
  voicemail: boolean;
  max_registrations: number | null;
  dids: string[];
}

type VmFlags = Record<string, boolean>;

interface ExtensionDetail extends ExtensionRow {
  nat: boolean;
  has_secret: boolean;
  secret: string;
  voicemail_settings: { enabled: boolean; mailbox: string; password: string; email: string; pager: string; opexten: string; flags: VmFlags };
  conference: { enabled: boolean; pin: string };
  gui_privs: Record<string, boolean>;
  ring_group_members: string[];
}

interface Options {
  companies: { cdr: number; company: string }[];
  dialplans: string[];
  gui_privs: string[];
}

interface SaveResult { ext: string; warnings: string[] }

interface FormState {
  ext: string;
  name: string;
  cidNumber: string;
  secret: string;
  dialplan: string;
  cdr: string;
  maxReg: string;
  nat: boolean;
  directory: boolean;
  record: boolean;
  vmEnabled: boolean;
  vmMailbox: string;
  vmPassword: string;
  vmEmail: string;
  vmPager: string;
  vmOpexten: string;
  vmFlags: VmFlags;
  resetVm: boolean;
  confEnabled: boolean;
  confPin: string;
  privs: Record<string, boolean> | null;
}

const VM_FLAG_LABELS: [string, string, string][] = [
  ['attach', 'provisioning.vm.attach', 'Attach the message to the email'],
  ['saycid', 'provisioning.vm.saycid', 'Say the caller ID'],
  ['operator', 'provisioning.vm.operator', 'Press 0 for the operator'],
  ['review', 'provisioning.vm.review', 'Let callers review their message'],
  ['delete', 'provisioning.vm.delete', 'Delete the voicemail after emailing it'],
  ['nextaftercmd', 'provisioning.vm.nextaftercmd', 'Play the next message after a command'],
  ['forcename', 'provisioning.vm.forcename', 'Require the user to record a name'],
  ['forcegreetings', 'provisioning.vm.forcegreetings', 'Require the user to record a greeting'],
];

const BLANK_FLAGS: VmFlags = {
  attach: true, saycid: true, operator: true, review: true, delete: true, nextaftercmd: true, forcename: true, forcegreetings: true,
};

const BLANK: FormState = {
  ext: '', name: '', cidNumber: '', secret: '', dialplan: '', cdr: '', maxReg: '1', nat: false, directory: true, record: false,
  vmEnabled: true, vmMailbox: '', vmPassword: '', vmEmail: '', vmPager: '', vmOpexten: '', vmFlags: BLANK_FLAGS, resetVm: false,
  confEnabled: false, confPin: '', privs: null,
};

/** 16 letters and digits from the browser's CSPRNG, the same alphabet the server uses. */
function randomSecret(): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function formFromDetail(d: ExtensionDetail): FormState {
  return {
    ext: d.ext, name: d.name, cidNumber: d.cid_number === d.ext ? '' : d.cid_number, secret: d.secret,
    dialplan: d.dialplan ?? '', cdr: d.cdr ?? '', maxReg: String(d.max_registrations ?? 1), nat: d.nat,
    directory: d.directory, record: d.record,
    vmEnabled: d.voicemail_settings.enabled, vmMailbox: d.voicemail_settings.mailbox === d.ext ? '' : d.voicemail_settings.mailbox,
    vmPassword: d.voicemail_settings.password, vmEmail: d.voicemail_settings.email, vmPager: d.voicemail_settings.pager,
    vmOpexten: d.voicemail_settings.opexten === 'XXXX' ? '' : d.voicemail_settings.opexten, vmFlags: d.voicemail_settings.flags, resetVm: false,
    confEnabled: d.conference.enabled, confPin: d.conference.pin, privs: d.gui_privs,
  };
}

/** The request body for a save. A blank secret/PIN is left out so the server keeps or generates it. */
function bodyFromForm(f: FormState, editing: boolean) {
  return {
    ...(editing ? {} : { ext: f.ext.trim() }),
    name: f.name.trim(),
    cid_number: f.cidNumber.trim(),
    ...(f.secret.trim() ? { secret: f.secret.trim() } : {}),
    dialplan: f.dialplan.trim(),
    cdr: Number(f.cdr),
    max_registrations: Number(f.maxReg),
    nat: f.nat,
    directory: f.directory,
    record: f.record,
    voicemail: {
      enabled: f.vmEnabled,
      mailbox: f.vmMailbox.trim(),
      ...(f.vmPassword.trim() ? { password: f.vmPassword.trim() } : {}),
      email: f.vmEmail.trim(),
      pager: f.vmPager.trim(),
      opexten: f.vmOpexten.trim(),
      flags: f.vmFlags,
    },
    conference: { enabled: f.confEnabled, ...(f.confPin.trim() ? { pin: f.confPin.trim() } : {}) },
    ...(f.privs ? { gui_privs: f.privs } : {}),
    ...(editing && f.resetVm ? { reset_voicemail: true } : {}),
  };
}

export function ProvisioningPanel() {
  const { t } = useTranslation();
  const [confirm, confirmDialog] = useConfirm();
  const [rows, setRows] = useState<ExtensionRow[]>([]);
  const [options, setOptions] = useState<Options | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState<{ tone: 'success' | 'warning' | 'error'; text: string } | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(BLANK);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [opening, setOpening] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [list, opts] = await Promise.all([
        api<ExtensionRow[]>('/api/provisioning/extensions'),
        api<Options>('/api/provisioning/options'),
      ]);
      setRows(list);
      setOptions(opts);
    } catch (e) {
      setLoadError(messageOf(e, t('provisioning.loadFailed', 'Could not load extensions')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) =>
      [r.ext, r.name, r.company ?? '', r.dialplan ?? '', r.mac ?? '', ...r.dids].some((v) => v.toLowerCase().includes(q)));
  }, [rows, search]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  function openCreate() {
    setEditing(null);
    setFormError(null);
    setForm({ ...BLANK, secret: randomSecret(), cdr: options?.companies[0] ? String(options.companies[0].cdr) : '', dialplan: options?.dialplans[0] ?? '' });
    setModalOpen(true);
  }

  async function openEdit(ext: string) {
    setOpening(true);
    setMessage(null);
    try {
      const d = await api<ExtensionDetail>(`/api/provisioning/extensions/${ext}`);
      setEditing(ext);
      setFormError(null);
      setForm(formFromDetail(d));
      setModalOpen(true);
    } catch (e) {
      setMessage({ tone: 'error', text: messageOf(e, t('provisioning.openFailed', 'Could not open the extension')) });
    } finally {
      setOpening(false);
    }
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const body = bodyFromForm(form, editing !== null);
      const res = editing
        ? await api<SaveResult>(`/api/provisioning/extensions/${editing}`, { method: 'PUT', body })
        : await api<SaveResult>('/api/provisioning/extensions', { method: 'POST', body });
      setModalOpen(false);
      setMessage(res.warnings?.length
        ? { tone: 'warning', text: `${t('provisioning.savedWithWarnings', 'Saved, but:')} ${res.warnings.join(' ')}` }
        : { tone: 'success', text: editing ? t('provisioning.updated', 'Extension {{ext}} updated', { ext: res.ext }) : t('provisioning.created', 'Extension {{ext}} created', { ext: res.ext }) });
      await load();
    } catch (err) {
      setFormError(messageOf(err, t('provisioning.saveFailed', 'Could not save the extension')));
    } finally {
      setSaving(false);
    }
  }

  async function remove(row: ExtensionRow) {
    const ok = await confirm({
      title: t('provisioning.deleteTitle', 'Delete extension {{ext}}?', { ext: row.ext }),
      message: t('provisioning.deleteConfirm', {
        defaultValue: 'Delete {{name}} ({{ext}})? Its SIP account, voicemail, DIDs and settings are removed and its phone is released. This cannot be undone.',
        name: row.name, ext: row.ext,
      }),
      confirmLabel: t('common.delete', 'Delete'),
      cancelLabel: t('common.cancel', 'Cancel'),
      tone: 'danger',
    });
    if (!ok) return;
    try {
      const res = await api<SaveResult>(`/api/provisioning/extensions/${row.ext}`, { method: 'DELETE' });
      setMessage(res.warnings?.length
        ? { tone: 'warning', text: `${t('provisioning.deletedWithWarnings', 'Deleted, but:')} ${res.warnings.join(' ')}` }
        : { tone: 'success', text: t('provisioning.deleted', 'Extension {{ext}} deleted', { ext: row.ext }) });
      await load();
    } catch (err) {
      setMessage({ tone: 'error', text: messageOf(err, t('provisioning.deleteFailed', 'Could not delete the extension')) });
    }
  }

  const addButton = (
    <button type="button" className="btn btn-primary" onClick={openCreate} disabled={!options}>
      <Plus size={14} /> {t('provisioning.add', 'Add extension')}
    </button>
  );

  const companyOptions = (options?.companies ?? []).map((c) => ({ value: String(c.cdr), label: `${c.company} (${c.cdr})` }));
  const dialplanOptions = Array.from(new Set([...(options?.dialplans ?? []), ...(form.dialplan ? [form.dialplan] : [])])).map((d) => ({ value: d, label: d }));

  return (
    <Page
      icon={Cable}
      title={t('provisioning.title', 'Provisioning')}
      count={rows.length}
      actions={addButton}
      toolbar={
        <Toolbar
          search={<SearchInput value={search} onChange={setSearch} label={t('provisioning.search', 'Search extensions')} placeholder={t('provisioning.searchPlaceholder', 'Extension, name, company, MAC or DID')} urlSync={false} />}
          actions={<button type="button" className="btn btn-ghost" onClick={() => void load()} disabled={loading}><RefreshCw size={14} /> {t('common.refresh', 'Refresh')}</button>}
        />
      }
    >
      {message && <Alert tone={message.tone} onDismiss={() => setMessage(null)}>{message.text}</Alert>}
      {loadError && (
        <Alert tone="error" action={<button type="button" className="btn" onClick={() => void load()}><RefreshCw size={14} /> {t('common.retry', 'Retry')}</button>}>
          {loadError}
        </Alert>
      )}

      {loading && rows.length === 0 ? (
        <Loading label={t('provisioning.loading', 'Loading extensions…')} />
      ) : (
        <Table
          framed
          caption={t('provisioning.title', 'Provisioning')}
          rows={visible}
          rowKey={(r) => r.ext}
          empty={
            <EmptyState
              icon={Cable}
              title={search.trim() ? t('provisioning.noMatches', 'No matching extensions') : t('provisioning.empty', 'No extensions yet')}
              description={search.trim() ? undefined : t('provisioning.emptyHint', 'Add the first extension to create its SIP account and voicemail.')}
              action={search.trim() ? undefined : addButton}
            />
          }
          columns={[
            { key: 'ext', header: t('provisioning.col.ext', 'Ext'), cell: (r) => <span className="u-mono u-semibold">{r.ext}</span> },
            { key: 'name', header: t('provisioning.col.name', 'Name'), primary: true, cell: (r) => <span className="u-semibold">{r.name}</span> },
            { key: 'company', header: t('provisioning.col.company', 'Company'), hideOnMobile: true, cell: (r) => r.company ?? <span className="u-fg-muted">{r.cdr ?? '—'}</span> },
            { key: 'dialplan', header: t('provisioning.col.dialplan', 'Dialplan'), hideOnMobile: true, cell: (r) => <span className="u-mono u-text-sm">{r.dialplan ?? '—'}</span> },
            {
              key: 'phone', header: t('provisioning.col.phone', 'Phone'),
              cell: (r) => (r.mac
                ? <span className="u-mono u-text-sm">{r.mac}{r.line ? ` · ${t('provisioning.line', 'line {{n}}', { n: r.line })}` : ''}</span>
                : <span className="u-fg-muted">{t('provisioning.noPhone', 'None')}</span>),
            },
            {
              key: 'features', header: t('provisioning.col.features', 'Features'), hideOnMobile: true,
              cell: (r) => (
                <div className="u-row u-wrap u-gap-1">
                  {r.voicemail && <Badge tone="info">{t('provisioning.badge.vm', 'VM')}</Badge>}
                  {r.record && <Badge tone="warning">{t('provisioning.badge.rec', 'Rec')}</Badge>}
                  {r.ringgroup && <Badge tone="purple">{t('provisioning.badge.rg', 'RG')}</Badge>}
                  {r.dids.map((d) => <Badge key={d} tone="neutral" className="u-mono">{d}</Badge>)}
                </div>
              ),
            },
            {
              key: 'actions', header: t('common.actions', 'Actions'), align: 'end',
              cell: (r) => (
                <div className="u-row u-gap-1 u-justify-end">
                  <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => void openEdit(r.ext)} disabled={opening}
                    title={t('common.edit', 'Edit')} aria-label={`${t('common.edit', 'Edit')} ${r.ext}`}><Pencil size={14} /></button>
                  <button type="button" className="btn btn-ghost btn-danger btn-sm btn-icon" onClick={() => void remove(r)}
                    title={t('common.delete', 'Delete')} aria-label={`${t('common.delete', 'Delete')} ${r.ext}`}><Trash2 size={14} /></button>
                </div>
              ),
            },
          ]}
        />
      )}

      <Modal
        open={modalOpen}
        onClose={() => !saving && setModalOpen(false)}
        title={editing ? t('provisioning.editTitle', 'Edit extension {{ext}}', { ext: editing }) : t('provisioning.addTitle', 'Add extension')}
        icon={<Cable size={16} />}
        width="xl"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setModalOpen(false)} disabled={saving}>{t('common.cancel', 'Cancel')}</button>
            <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save()}>
              {saving ? <Loader2 size={14} className="spinner" /> : editing ? <Save size={14} /> : <Plus size={14} />}
              {editing ? t('common.saveChanges', 'Save changes') : t('provisioning.create', 'Create extension')}
            </button>
          </>
        }
      >
        <form onSubmit={(e) => void save(e)} className="u-col u-gap-4">
          {formError && <Alert tone="error" onDismiss={() => setFormError(null)}>{formError}</Alert>}

          <FormSection title={t('provisioning.section.basics', 'Basics')} first>
            <FormRow>
              <FormField label={t('provisioning.field.ext', 'Extension')} htmlFor="pv-ext" required hint={editing ? undefined : t('provisioning.field.extHint', '3 or 4 digits')}>
                <input id="pv-ext" className="form-input u-mono" value={form.ext} disabled={editing !== null}
                  inputMode="numeric" maxLength={4} onChange={(e) => set('ext', e.target.value.replace(/\D/g, ''))} />
              </FormField>
              <FormField label={t('provisioning.field.name', 'Name')} htmlFor="pv-name" required hint={t('provisioning.field.nameHint', 'Shown as the caller ID name; up to 31 characters')}>
                <input id="pv-name" className="form-input" value={form.name} maxLength={31}
                  onChange={(e) => set('name', e.target.value)} />
              </FormField>
            </FormRow>
            <FormRow>
              <FormField label={t('provisioning.field.company', 'Company (CDR)')} required>
                <Dropdown size="md" options={companyOptions} value={form.cdr} onChange={(v) => set('cdr', v)}
                  placeholder={t('provisioning.field.companyPlaceholder', 'Choose a company')} ariaLabel={t('provisioning.field.company', 'Company (CDR)')} />
              </FormField>
              <FormField label={t('provisioning.field.dialplan', 'Dialplan')} required hint={t('provisioning.field.dialplanHint', 'Outbound calling privilege')}>
                <Dropdown size="md" options={dialplanOptions} value={form.dialplan} onChange={(v) => set('dialplan', v)}
                  placeholder={t('provisioning.field.dialplanPlaceholder', 'Choose a dialplan')} ariaLabel={t('provisioning.field.dialplan', 'Dialplan')} />
              </FormField>
            </FormRow>
            <FormRow>
              <FormField label={t('provisioning.field.cidNumber', 'Caller ID number')} htmlFor="pv-cid" hint={t('provisioning.field.cidNumberHint', 'Leave blank to use the extension')}>
                <input id="pv-cid" className="form-input u-mono" value={form.cidNumber} maxLength={20} onChange={(e) => set('cidNumber', e.target.value)} />
              </FormField>
              <FormField label={t('provisioning.field.maxReg', 'Phones that can register')} htmlFor="pv-max">
                <input id="pv-max" className="form-input" type="number" min={1} max={10} value={form.maxReg} onChange={(e) => set('maxReg', e.target.value)} />
              </FormField>
            </FormRow>
          </FormSection>

          <FormSection title={t('provisioning.section.sip', 'SIP account')}>
            <FormField
              label={t('provisioning.field.secret', 'SIP secret')} htmlFor="pv-secret"
              hint={editing ? t('provisioning.field.secretEditHint', 'Hidden. Leave as is to keep it, or generate a new one.') : t('provisioning.field.secretHint', '8 to 40 letters, digits, dot, dash or underscore')}
            >
              <div className="u-row u-gap-2">
                <input id="pv-secret" className="form-input u-mono u-flex-1" value={form.secret} autoComplete="off"
                  type={form.secret === MASK ? 'password' : 'text'} onChange={(e) => set('secret', e.target.value)} />
                <button type="button" className="btn" onClick={() => set('secret', randomSecret())}>
                  <KeyRound size={14} /> {t('provisioning.generate', 'Generate')}
                </button>
              </div>
            </FormField>
            <div className="u-col u-gap-2">
              <Toggle checked={form.nat} onChange={(v) => set('nat', v)} label={t('provisioning.field.nat', 'Remote phone (behind NAT)')}
                description={t('provisioning.field.natHint', 'Sets force_rport for phones outside the office network')} />
              <Toggle checked={form.directory} onChange={(v) => set('directory', v)} label={t('provisioning.field.directory', 'List in the directory')} />
              <Toggle checked={form.record} onChange={(v) => set('record', v)} label={t('provisioning.field.record', 'Record calls')} />
            </div>
          </FormSection>

          <FormSection title={t('provisioning.section.voicemail', 'Voicemail')}>
            <Toggle checked={form.vmEnabled} onChange={(v) => set('vmEnabled', v)} label={t('provisioning.field.vm', 'Voicemail enabled')} />
            {form.vmEnabled && (
              <>
                <FormRow>
                  <FormField label={t('provisioning.field.vmMailbox', 'Mailbox')} htmlFor="pv-mb" hint={t('provisioning.field.vmMailboxHint', 'Leave blank to use the extension')}>
                    <input id="pv-mb" className="form-input u-mono" value={form.vmMailbox} inputMode="numeric" maxLength={11}
                      onChange={(e) => set('vmMailbox', e.target.value.replace(/\D/g, ''))} />
                  </FormField>
                  <FormField label={t('provisioning.field.vmPin', 'Voicemail PIN')} htmlFor="pv-pin" hint={editing ? t('provisioning.field.vmPinEditHint', 'Hidden. Type a new one to change it.') : t('provisioning.field.vmPinHint', 'Leave blank to use the mailbox number')}>
                    <input id="pv-pin" className="form-input u-mono" value={form.vmPassword} autoComplete="off" maxLength={12}
                      type={form.vmPassword === MASK ? 'password' : 'text'} onChange={(e) => set('vmPassword', e.target.value)} />
                  </FormField>
                </FormRow>
                <FormRow>
                  <FormField label={t('provisioning.field.vmEmail', 'Email')} htmlFor="pv-email">
                    <input id="pv-email" className="form-input" type="email" value={form.vmEmail} maxLength={50} onChange={(e) => set('vmEmail', e.target.value)} />
                  </FormField>
                  <FormField label={t('provisioning.field.vmPager', 'Pager / SMS email')} htmlFor="pv-pager">
                    <input id="pv-pager" className="form-input" value={form.vmPager} maxLength={50} onChange={(e) => set('vmPager', e.target.value)} />
                  </FormField>
                </FormRow>
                <AdvancedSection label={t('provisioning.section.vmOptions', 'Voicemail options')}>
                  <div className="u-col u-gap-1">
                    <FormField label={t('provisioning.field.vmOp', 'Operator extension')} htmlFor="pv-op" hint={t('provisioning.field.vmOpHint', 'Where "0" goes from voicemail; blank for none')}>
                      <input id="pv-op" className="form-input u-mono" value={form.vmOpexten} maxLength={4} onChange={(e) => set('vmOpexten', e.target.value)} />
                    </FormField>
                    {VM_FLAG_LABELS.map(([flag, key, label]) => (
                      <Checkbox key={flag} checked={!!form.vmFlags[flag]} label={t(key, label)}
                        onChange={(v) => set('vmFlags', { ...form.vmFlags, [flag]: v })} />
                    ))}
                    {editing && (
                      <Checkbox checked={form.resetVm} onChange={(v) => set('resetVm', v)}
                        label={t('provisioning.field.resetVm', 'Reset the voicemail PIN to the mailbox number and delete all messages')} />
                    )}
                  </div>
                </AdvancedSection>
              </>
            )}
          </FormSection>

          <FormSection title={t('provisioning.section.conference', 'Conference room')}>
            <Toggle checked={form.confEnabled} onChange={(v) => set('confEnabled', v)} label={t('provisioning.field.conf', 'Conference room on this extension number')} />
            {form.confEnabled && (
              <FormField label={t('provisioning.field.confPin', 'Conference PIN')} htmlFor="pv-cpin" hint={editing ? t('provisioning.field.vmPinEditHint', 'Hidden. Type a new one to change it.') : undefined}>
                <input id="pv-cpin" className="form-input u-mono" value={form.confPin} autoComplete="off" maxLength={20}
                  type={form.confPin === MASK ? 'password' : 'text'} onChange={(e) => set('confPin', e.target.value)} />
              </FormField>
            )}
          </FormSection>

          {editing && form.privs && options && (
            <AdvancedSection label={t('provisioning.section.privs', 'Phone panel permissions')}>
              <div className="u-col u-gap-1">
                {options.gui_privs.map((p) => (
                  <Checkbox key={p} checked={!!form.privs?.[p]} label={<span className="u-mono u-text-sm">{p}</span>}
                    onChange={(v) => set('privs', { ...(form.privs ?? {}), [p]: v })} />
                ))}
              </div>
            </AdvancedSection>
          )}
          {!editing && (
            <p className="up-hint">{t('provisioning.privsNote', 'New extensions start with the permissions of the "default" panel template. Edit them afterwards if needed.')}</p>
          )}
        </form>
      </Modal>
      {confirmDialog}
    </Page>
  );
}

export default ProvisioningPanel;
