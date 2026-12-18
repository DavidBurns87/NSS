import { useCallback, useEffect, useMemo, useState } from 'react';
import { Cable, Loader2, Pencil, Phone, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api, messageOf } from '../lib/api';
import {
  Alert, Badge, Dropdown, EmptyState, FormField, FormRow, FormSection,
  Loading, Modal, Page, SearchInput, Table, Toggle, Toolbar, useConfirm,
} from './ui';

interface PhoneRow {
  mac: string;
  type: string;
  owner: string;
  extra_owners: string[];
  description: string;
  code: string;
  gmt: number | null;
  extensions: { ext: string; line: number }[];
}

interface PhoneDetail extends PhoneRow {
  ringtone: string;
  features: Record<string, boolean>;
  custom_ringtones: string[];
}

interface FeatureTemplate { feature: string; label: string; init: boolean }

interface Options {
  types: string[];
  codes: Record<string, string[]>;
  ringtones: string[];
  features: Record<string, FeatureTemplate[]>;
}

interface SaveResult { mac: string; warnings: string[] }

interface FormState {
  mac: string;
  type: string;
  description: string;
  code: string;
  gmt: string;
  ringtone: string;
  features: Record<string, boolean>;
}

const DEFAULT_GMT = '-6';
const DEFAULT_RINGTONE = 'Digium';
/** -12 to 13 in half-hour steps, as PhoneManager offers. */
const GMT_OPTIONS = Array.from({ length: 51 }, (_, i) => {
  const v = -12 + i / 2;
  return { value: String(v), label: v > 0 ? `+${v}` : String(v) };
});

const BLANK: FormState = { mac: '', type: '', description: '', code: '', gmt: DEFAULT_GMT, ringtone: DEFAULT_RINGTONE, features: {} };

/** aa:bb:cc:dd:ee:ff from whatever was typed or pasted (dashes, dots, no separators, upper case). */
export function normalizeMacInput(v: string): string {
  const hex = v.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  return hex.length === 12 ? hex.match(/../g)!.join(':') : v.trim().toLowerCase();
}

const defaultsFor = (options: Options | null, type: string): Record<string, boolean> =>
  Object.fromEntries((options?.features[type] ?? []).map((f) => [f.feature, f.init]));

function formFromDetail(d: PhoneDetail): FormState {
  return {
    mac: d.mac, type: d.type, description: d.description, code: d.code,
    gmt: String(d.gmt ?? DEFAULT_GMT), ringtone: d.ringtone || DEFAULT_RINGTONE, features: { ...d.features },
  };
}

export function PhonesPanel({ tabs }: { tabs?: React.ReactNode }) {
  const { t } = useTranslation();
  const [confirm, confirmDialog] = useConfirm();

  const [rows, setRows] = useState<PhoneRow[]>([]);
  const [options, setOptions] = useState<Options | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState<{ tone: 'success' | 'warning' | 'error'; text: string } | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<PhoneDetail | null>(null);
  const [form, setForm] = useState<FormState>(BLANK);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [opening, setOpening] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [list, opts] = await Promise.all([
        api<PhoneRow[]>('/api/provisioning/phones'),
        api<Options>('/api/provisioning/phone-options'),
      ]);
      setRows(list);
      setOptions(opts);
    } catch (e) {
      setLoadError(messageOf(e, t('provisioning.phones.loadFailed', 'Could not load phones')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) =>
      [r.mac, r.mac.replace(/:/g, ''), r.type, r.owner, r.description, r.code, ...r.extra_owners, ...r.extensions.map((e) => e.ext)]
        .some((v) => v.toLowerCase().includes(q)));
  }, [rows, search]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  /** A new type brings its own code releases and feature checkboxes. */
  function chooseType(type: string) {
    setForm((f) => ({ ...f, type, code: options?.codes[type]?.[0] ?? '', features: defaultsFor(options, type) }));
  }

  function openCreate() {
    const type = options?.types.includes('digiump') ? 'digiump' : options?.types[0] ?? '';
    setEditing(null);
    setFormError(null);
    setForm({ ...BLANK, type, code: options?.codes[type]?.[0] ?? '', features: defaultsFor(options, type) });
    setModalOpen(true);
  }

  async function openEdit(mac: string) {
    setOpening(true);
    setMessage(null);
    try {
      const d = await api<PhoneDetail>(`/api/provisioning/phones/${mac}`);
      setEditing(d);
      setFormError(null);
      setForm(formFromDetail(d));
      setModalOpen(true);
    } catch (e) {
      setMessage({ tone: 'error', text: messageOf(e, t('provisioning.phones.openFailed', 'Could not open the phone')) });
    } finally {
      setOpening(false);
    }
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const body = {
        ...(editing ? {} : { mac: normalizeMacInput(form.mac), type: form.type }),
        description: form.description.trim(),
        code: form.code,
        gmt: Number(form.gmt),
        ringtone: form.ringtone,
        features: form.features,
      };
      const res = editing
        ? await api<SaveResult>(`/api/provisioning/phones/${editing.mac}`, { method: 'PUT', body })
        : await api<SaveResult>('/api/provisioning/phones', { method: 'POST', body });
      setModalOpen(false);
      setMessage(res.warnings?.length
        ? { tone: 'warning', text: `${t('provisioning.savedWithWarnings', 'Saved, but:')} ${res.warnings.join(' ')}` }
        : { tone: 'success', text: editing ? t('provisioning.phones.updated', 'Phone {{mac}} updated', { mac: res.mac }) : t('provisioning.phones.created', 'Phone {{mac}} created', { mac: res.mac }) });
      await load();
    } catch (err) {
      setFormError(messageOf(err, t('provisioning.phones.saveFailed', 'Could not save the phone')));
    } finally {
      setSaving(false);
    }
  }

  async function remove(row: PhoneRow) {
    const linked = row.extensions.map((x) => x.ext).join(', ');
    const ok = await confirm({
      title: t('provisioning.phones.deleteTitle', 'Delete phone {{mac}}?', { mac: row.mac }),
      message: linked
        ? t('provisioning.phones.deleteLinked', {
          defaultValue: 'Delete {{mac}}? Extension(s) {{linked}} are unlinked from it and its provisioning files are removed. This cannot be undone.',
          mac: row.mac, linked,
        })
        : t('provisioning.phones.deleteConfirm', { defaultValue: 'Delete {{mac}}? Its settings and provisioning files are removed. This cannot be undone.', mac: row.mac }),
      confirmLabel: t('common.delete', 'Delete'),
      cancelLabel: t('common.cancel', 'Cancel'),
      tone: 'danger',
    });
    if (!ok) return;
    try {
      const res = await api<SaveResult>(`/api/provisioning/phones/${row.mac}`, { method: 'DELETE' });
      setMessage(res.warnings?.length
        ? { tone: 'warning', text: `${t('provisioning.deletedWithWarnings', 'Deleted, but:')} ${res.warnings.join(' ')}` }
        : { tone: 'success', text: t('provisioning.phones.deleted', 'Phone {{mac}} deleted', { mac: row.mac }) });
      await load();
    } catch (err) {
      setMessage({ tone: 'error', text: messageOf(err, t('provisioning.phones.deleteFailed', 'Could not delete the phone')) });
    }
  }

  const addButton = (
    <button type="button" className="btn btn-primary" onClick={openCreate} disabled={!options}>
      <Plus size={14} /> {t('provisioning.phones.add', 'Add phone')}
    </button>
  );

  const typeOptions = (options?.types ?? []).map((v) => ({ value: v, label: v }));
  // A phone keeps working with a release or ringtone that has since left the lists, so show it.
  const withCurrent = (list: string[], current: string) => [...list, ...(current && !list.includes(current) ? [current] : [])].map((v) => ({ value: v, label: v }));
  const codeOptions = withCurrent(options?.codes[form.type] ?? [], form.code);
  const ringtoneOptions = withCurrent([...(options?.ringtones ?? []), ...(editing?.custom_ringtones ?? [])], form.ringtone);
  const templates = options?.features[form.type] ?? [];
  const hasRingtone = /digium/i.test(form.type);
  const ringtoneEnabled = form.features.Ringtone !== false;
  const gmtOptions = GMT_OPTIONS.some((o) => o.value === form.gmt) ? GMT_OPTIONS : [...GMT_OPTIONS, { value: form.gmt, label: form.gmt }];

  return (
    <Page
      icon={Phone}
      title={t('provisioning.title', 'Provisioning')}
      count={rows.length}
      tabs={tabs}
      actions={addButton}
      toolbar={
        <Toolbar
          search={<SearchInput value={search} onChange={setSearch} label={t('provisioning.phones.search', 'Search phones')} placeholder={t('provisioning.phones.searchPlaceholder', 'MAC, type, owner, extension or description')} urlSync={false} />}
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
        <Loading label={t('provisioning.phones.loading', 'Loading phones…')} />
      ) : (
        <Table
          framed
          caption={t('provisioning.phones.title', 'Phones')}
          rows={visible}
          rowKey={(r) => r.mac}
          empty={
            <EmptyState
              icon={Phone}
              title={search.trim() ? t('provisioning.phones.noMatches', 'No matching phones') : t('provisioning.phones.empty', 'No phones yet')}
              description={search.trim() ? undefined : t('provisioning.phones.emptyHint', 'Add a phone by its MAC address, then link it to an extension.')}
              action={search.trim() ? undefined : addButton}
            />
          }
          columns={[
            { key: 'mac', header: t('provisioning.phones.col.mac', 'MAC'), primary: true, cell: (r) => <span className="u-mono u-semibold">{r.mac}</span> },
            { key: 'type', header: t('provisioning.phones.col.type', 'Type'), cell: (r) => <Badge tone="info">{r.type}</Badge> },
            {
              key: 'owner', header: t('provisioning.phones.col.owner', 'User'),
              cell: (r) => (r.owner && r.owner !== 'UNASSIGNED'
                ? <span>{r.owner}{r.extra_owners.length ? <span className="u-fg-muted"> +{r.extra_owners.length}</span> : null}</span>
                : <span className="u-fg-muted">{t('provisioning.phones.unassigned', 'Unassigned')}</span>),
            },
            {
              key: 'extensions', header: t('provisioning.phones.col.extensions', 'Extensions'), hideOnMobile: true,
              cell: (r) => (r.extensions.length
                ? <div className="u-row u-wrap u-gap-1">{r.extensions.map((x) => <Badge key={`${x.ext}-${x.line}`} tone="neutral" className="u-mono">{x.ext}{x.line ? ` · ${x.line}` : ''}</Badge>)}</div>
                : <span className="u-fg-muted">—</span>),
            },
            { key: 'description', header: t('provisioning.phones.col.description', 'Description'), hideOnMobile: true, cell: (r) => r.description || <span className="u-fg-muted">—</span> },
            { key: 'code', header: t('provisioning.phones.col.code', 'Code release'), hideOnMobile: true, cell: (r) => <span className="u-mono u-text-sm">{r.code || '—'}</span> },
            {
              key: 'actions', header: t('common.actions', 'Actions'), align: 'end',
              cell: (r) => (
                <div className="u-row u-gap-1 u-justify-end">
                  <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => void openEdit(r.mac)} disabled={opening}
                    title={t('common.edit', 'Edit')} aria-label={`${t('common.edit', 'Edit')} ${r.mac}`}><Pencil size={14} /></button>
                  <button type="button" className="btn btn-ghost btn-danger btn-sm btn-icon" onClick={() => void remove(r)}
                    title={t('common.delete', 'Delete')} aria-label={`${t('common.delete', 'Delete')} ${r.mac}`}><Trash2 size={14} /></button>
                </div>
              ),
            },
          ]}
        />
      )}

      <Modal
        open={modalOpen}
        onClose={() => !saving && setModalOpen(false)}
        title={editing ? t('provisioning.phones.editTitle', 'Edit phone {{mac}}', { mac: editing.mac }) : t('provisioning.phones.addTitle', 'Add phone')}
        icon={<Cable size={16} />}
        width="lg"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setModalOpen(false)} disabled={saving}>{t('common.cancel', 'Cancel')}</button>
            <button type="button" className="btn btn-primary" disabled={saving || !form.type} onClick={() => void save()}>
              {saving ? <Loader2 size={14} className="spinner" /> : editing ? <Save size={14} /> : <Plus size={14} />}
              {editing ? t('common.saveChanges', 'Save changes') : t('provisioning.phones.create', 'Create phone')}
            </button>
          </>
        }
      >
        <form onSubmit={(e) => void save(e)} className="u-col u-gap-4">
          {formError && <Alert tone="error" onDismiss={() => setFormError(null)}>{formError}</Alert>}

          <FormSection title={t('provisioning.phones.section.phone', 'Phone')} first>
            <FormRow>
              <FormField label={t('provisioning.phones.field.type', 'Type')} required hint={editing ? t('provisioning.phones.field.typeLocked', 'Cannot be changed; delete and re-add the phone') : t('provisioning.phones.field.typeHint', 'Manufacturer / model family')}>
                <Dropdown size="md" options={typeOptions} value={form.type} onChange={chooseType} disabled={editing !== null}
                  placeholder={t('provisioning.phones.field.typePlaceholder', 'Choose a type')} ariaLabel={t('provisioning.phones.field.type', 'Type')} />
              </FormField>
              <FormField label={t('provisioning.phones.field.mac', 'MAC address')} htmlFor="ph-mac" required hint={editing ? undefined : t('provisioning.phones.field.macHint', 'Any format, e.g. 00:15:65:aa:bb:cc')}>
                <input id="ph-mac" className="form-input u-mono" value={form.mac} disabled={editing !== null} maxLength={17}
                  spellCheck={false} autoComplete="off"
                  onChange={(e) => set('mac', e.target.value)} onBlur={() => set('mac', normalizeMacInput(form.mac))} />
              </FormField>
            </FormRow>
            {editing && (
              <FormField label={t('provisioning.phones.field.owner', 'Assigned to')}>
                <p className="u-muted">
                  {editing.owner && editing.owner !== 'UNASSIGNED'
                    ? [editing.owner, ...editing.extra_owners].join(', ')
                    : t('provisioning.phones.unassigned', 'Unassigned')}
                  {editing.extensions.length > 0 && ` (${editing.extensions.map((x) => x.ext).join(', ')})`}
                </p>
              </FormField>
            )}
            <FormField label={t('provisioning.phones.field.description', 'Description')} htmlFor="ph-desc" hint={t('provisioning.phones.field.descriptionHint', 'Where the phone is; up to 80 characters')}>
              <input id="ph-desc" className="form-input" value={form.description} maxLength={80} onChange={(e) => set('description', e.target.value)} />
            </FormField>
            <FormRow>
              <FormField label={t('provisioning.phones.field.code', 'Code release')} required hint={t('provisioning.phones.field.codeHint', 'Firmware to load on the phone')}>
                <Dropdown size="md" options={codeOptions} value={form.code} onChange={(v) => set('code', v)}
                  placeholder={t('provisioning.phones.field.codePlaceholder', 'Choose a release')} ariaLabel={t('provisioning.phones.field.code', 'Code release')} />
              </FormField>
              <FormField label={t('provisioning.phones.field.gmt', 'GMT offset')} hint={t('provisioning.phones.field.gmtHint', 'Hours from GMT, used to set the phone clock')}>
                <Dropdown size="md" options={gmtOptions} value={form.gmt} onChange={(v) => set('gmt', v)} ariaLabel={t('provisioning.phones.field.gmt', 'GMT offset')} />
              </FormField>
            </FormRow>
            {hasRingtone && (
              <FormField label={t('provisioning.phones.field.ringtone', 'Ringtone')} hint={ringtoneEnabled ? undefined : t('provisioning.phones.field.ringtoneOff', 'Turn on "Modify phone ringtone" below to change it')}>
                <Dropdown size="md" options={ringtoneOptions} value={form.ringtone} onChange={(v) => set('ringtone', v)} disabled={!ringtoneEnabled}
                  ariaLabel={t('provisioning.phones.field.ringtone', 'Ringtone')} />
              </FormField>
            )}
          </FormSection>

          {templates.length > 0 && (
            <FormSection title={t('provisioning.phones.section.features', 'Phone features')}>
              <div className="u-col u-gap-2">
                {templates.map((f) => (
                  <Toggle key={f.feature} checked={form.features[f.feature] ?? f.init}
                    onChange={(v) => setForm((s) => ({ ...s, features: { ...s.features, [f.feature]: v } }))} label={f.label} />
                ))}
              </div>
            </FormSection>
          )}
        </form>
      </Modal>
      {confirmDialog}
    </Page>
  );
}

export default PhonesPanel;
