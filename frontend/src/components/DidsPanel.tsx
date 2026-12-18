import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Pencil, PhoneIncoming, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api, messageOf } from '../lib/api';
import {
  Alert, Badge, EmptyState, FormField, FormSection,
  Loading, Modal, Page, SearchInput, Table, Toolbar, useConfirm,
} from './ui';

interface DidRow {
  id: number;
  did: string;
  ext: string;
  name: string;
  known: boolean;
}

interface Options { extensions: { ext: string; name: string }[] }

/** 2565551234 -> (256) 555-1234; anything else is shown as stored. */
function formatDid(did: string): string {
  return /^\d{10}$/.test(did) ? `(${did.slice(0, 3)}) ${did.slice(3, 6)}-${did.slice(6)}` : did;
}

const CONFIRM_ABOVE = 100;
const RANGE_MAX = 1000;

const digitsOf = (v: string) => v.replace(/[\s().-]/g, '');

/** How many numbers a range covers, or null while the two ends are not a usable range. */
function rangeCount(start: string, end: string): number | null {
  const a = digitsOf(start);
  const b = digitsOf(end);
  if (!/^\d{3,10}$/.test(a) || !/^\d{3,10}$/.test(b) || a.length !== b.length || Number(b) < Number(a)) return null;
  return Number(b) - Number(a) + 1;
}

interface RangeResult { total: number; added: number; skipped: number; warnings?: string[] }
interface WriteResult { did: string; warnings?: string[] }

/** Admin → DIDs: the phone numbers that reach the PBX and the extension each one rings. */
export function DidsPanel() {
  const { t } = useTranslation();
  const [confirm, confirmDialog] = useConfirm();

  const [rows, setRows] = useState<DidRow[]>([]);
  const [options, setOptions] = useState<Options | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState<{ tone: 'success' | 'warning' | 'error'; text: string } | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<DidRow | null>(null);
  const [did, setDid] = useState('');
  const [didEnd, setDidEnd] = useState('');
  const [mode, setMode] = useState<'single' | 'range'>('single');
  const [ext, setExt] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [list, opts] = await Promise.all([
        api<DidRow[]>('/api/provisioning/dids'),
        api<Options>('/api/provisioning/did-options'),
      ]);
      setRows(list);
      setOptions(opts);
    } catch (e) {
      setLoadError(messageOf(e, t('dids.loadFailed', 'Could not load the DIDs')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase().replace(/[\s().-]+/g, ' ').trim();
    if (!q) return rows;
    const digits = q.replace(/\D/g, '');
    return rows.filter((r) =>
      (digits && r.did.includes(digits)) || r.ext.includes(q) || r.name.toLowerCase().includes(q));
  }, [rows, search]);

  /** A success message, or a warning when the DUNDi file could not be updated. */
  function withWarnings(text: string, warnings?: string[]): { tone: 'success' | 'warning'; text: string } {
    return warnings?.length
      ? { tone: 'warning', text: `${text}. ${t('dids.fileWarning', 'But:')} ${warnings.join(' ')}` }
      : { tone: 'success', text };
  }

  function openAdd() {
    setEditing(null);
    setMode('single');
    setDid('');
    setDidEnd('');
    setExt('');
    setFormError(null);
    setModalOpen(true);
  }

  function openEdit(row: DidRow) {
    setEditing(row);
    setMode('single');
    setDid(row.did);
    setExt(row.ext);
    setFormError(null);
    setModalOpen(true);
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    setFormError(null);
    if (!editing && mode === 'range') {
      if (count === null) {
        setFormError(t('dids.rangeInvalid', 'Enter a first and last number with the same number of digits, the last not before the first.'));
        return;
      }
      if (count > RANGE_MAX) {
        setFormError(t('dids.rangeTooBig', 'A range can add at most {{max}} DIDs at once.', { max: RANGE_MAX }));
        return;
      }
      let confirmed = false;
      if (count > CONFIRM_ABOVE) {
        confirmed = await confirm({
          title: t('dids.rangeConfirmTitle', 'Add {{count}} DIDs?', { count }),
          message: t('dids.rangeConfirm', {
            defaultValue: 'This adds every number from {{start}} to {{end}} ({{count}} DIDs){{dest}}. Numbers that already exist are left as they are.',
            start: formatDid(digitsOf(did)), end: formatDid(digitsOf(didEnd)), count,
            dest: ext.trim() ? `, all ringing ${ext.trim()}` : ', not mapped to an extension',
          }),
          confirmLabel: t('dids.rangeConfirmButton', 'Add {{count}} DIDs', { count }),
          cancelLabel: t('common.cancel', 'Cancel'),
        });
        if (!confirmed) return;
      }
      setSaving(true);
      try {
        const res = await api<RangeResult>('/api/provisioning/dids/range', { method: 'POST', body: { start: did, end: didEnd, ext, confirmed } });
        setModalOpen(false);
        const text = res.skipped > 0
          ? t('dids.rangeAddedSkipped', '{{added}} DIDs added; {{skipped}} already existed and were left as they were', { added: res.added, skipped: res.skipped })
          : t('dids.rangeAdded', '{{added}} DIDs added', { added: res.added });
        setMessage(withWarnings(text, res.warnings));
        await load();
      } catch (err) {
        setFormError(messageOf(err, t('dids.saveFailed', 'Could not save the DID')));
      } finally {
        setSaving(false);
      }
      return;
    }
    setSaving(true);
    try {
      const body = { did, ext };
      const res = editing
        ? await api<WriteResult>(`/api/provisioning/dids/${editing.id}`, { method: 'PUT', body })
        : await api<WriteResult>('/api/provisioning/dids', { method: 'POST', body });
      setModalOpen(false);
      setMessage(withWarnings(
        editing
          ? t('dids.updated', 'DID {{did}} updated', { did: formatDid(res.did) })
          : t('dids.created', 'DID {{did}} added', { did: formatDid(res.did) }),
        res.warnings,
      ));
      await load();
    } catch (err) {
      setFormError(messageOf(err, t('dids.saveFailed', 'Could not save the DID')));
    } finally {
      setSaving(false);
    }
  }

  async function remove(row: DidRow) {
    const ok = await confirm({
      title: t('dids.deleteTitle', 'Delete DID {{did}}?', { did: formatDid(row.did) }),
      message: row.ext
        ? t('dids.deleteConfirmExt', { defaultValue: 'Calls to {{did}} will no longer reach {{ext}}.', did: formatDid(row.did), ext: row.ext })
        : t('dids.deleteConfirm', { defaultValue: 'Remove {{did}} from the DID list?', did: formatDid(row.did) }),
      confirmLabel: t('common.delete', 'Delete'),
      cancelLabel: t('common.cancel', 'Cancel'),
      tone: 'danger',
    });
    if (!ok) return;
    try {
      const res = await api<WriteResult>(`/api/provisioning/dids/${row.id}`, { method: 'DELETE' });
      setMessage(withWarnings(t('dids.deleted', 'DID {{did}} deleted', { did: formatDid(row.did) }), res.warnings));
      await load();
    } catch (err) {
      setMessage({ tone: 'error', text: messageOf(err, t('dids.deleteFailed', 'Could not delete the DID')) });
    }
  }

  const addButton = (
    <button type="button" className="btn btn-primary" onClick={openAdd}>
      <Plus size={14} /> {t('dids.add', 'Add DID')}
    </button>
  );

  const count = rangeCount(did, didEnd);
  const isRange = !editing && mode === 'range';
  const destination = ext.trim();
  const destinationKnown = options?.extensions.find((x) => x.ext === destination);

  return (
    <Page
      icon={PhoneIncoming}
      title={t('dids.title', 'DIDs')}
      count={rows.length}
      actions={addButton}
      toolbar={
        <Toolbar
          search={<SearchInput value={search} onChange={setSearch} label={t('dids.search', 'Search DIDs')} placeholder={t('dids.searchPlaceholder', 'Number, extension or name')} urlSync={false} />}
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
        <Loading label={t('dids.loading', 'Loading DIDs…')} />
      ) : (
        <Table
          framed
          caption={t('dids.title', 'DIDs')}
          rows={visible}
          rowKey={(r) => String(r.id)}
          empty={
            <EmptyState
              icon={PhoneIncoming}
              title={search.trim() ? t('dids.noMatches', 'No matching DIDs') : t('dids.empty', 'No DIDs yet')}
              description={search.trim() ? undefined : t('dids.emptyHint', 'Add the phone numbers that reach this PBX and choose where each one rings.')}
              action={search.trim() ? undefined : addButton}
            />
          }
          columns={[
            { key: 'did', header: t('dids.col.did', 'DID'), primary: true, cell: (r) => <span className="u-mono u-semibold">{formatDid(r.did)}</span> },
            {
              key: 'ext', header: t('dids.col.destination', 'Rings'),
              cell: (r) => r.ext
                ? (
                  <div className="u-row u-gap-2">
                    <span className="u-mono u-semibold">{r.ext}</span>
                    {r.name && <span className="u-fg-muted">— {r.name}</span>}
                    {!r.known && <Badge tone="warning">{t('dids.notAnExtension', 'not an extension')}</Badge>}
                  </div>
                )
                : <span className="u-fg-muted">{t('dids.unmapped', 'Not mapped')}</span>,
            },
            {
              key: 'actions', header: t('common.actions', 'Actions'), align: 'end',
              cell: (r) => (
                <div className="u-row u-gap-1 u-justify-end">
                  <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => openEdit(r)}
                    title={t('common.edit', 'Edit')} aria-label={`${t('common.edit', 'Edit')} ${r.did}`}><Pencil size={14} /></button>
                  <button type="button" className="btn btn-ghost btn-danger btn-sm btn-icon" onClick={() => void remove(r)}
                    title={t('common.delete', 'Delete')} aria-label={`${t('common.delete', 'Delete')} ${r.did}`}><Trash2 size={14} /></button>
                </div>
              ),
            },
          ]}
        />
      )}

      <Modal
        open={modalOpen}
        onClose={() => !saving && setModalOpen(false)}
        title={editing ? t('dids.editTitle', 'Edit DID') : isRange ? t('dids.addRangeTitle', 'Add a range of DIDs') : t('dids.addTitle', 'Add a DID')}
        icon={<PhoneIncoming size={16} />}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setModalOpen(false)} disabled={saving}>{t('common.cancel', 'Cancel')}</button>
            <button type="button" className="btn btn-primary" disabled={saving || !did.trim() || (isRange && !didEnd.trim())} onClick={() => void save()}>
              {saving ? <Loader2 size={14} className="spinner" /> : editing ? <Save size={14} /> : <Plus size={14} />}
              {editing ? t('common.saveChanges', 'Save changes') : isRange ? t('dids.createRange', 'Add range') : t('dids.create', 'Add DID')}
            </button>
          </>
        }
      >
        <form onSubmit={(e) => void save(e)} className="u-col u-gap-4">
          {formError && <Alert tone="error" onDismiss={() => setFormError(null)}>{formError}</Alert>}
          <FormSection title={t('dids.section', 'Number')} first>
            {!editing && (
              <div className="u-row u-gap-2" role="group" aria-label={t('dids.mode', 'How many numbers')}>
                <button type="button" className={`btn btn-sm${mode === 'single' ? ' btn-primary' : ''}`} aria-pressed={mode === 'single'} onClick={() => setMode('single')}>
                  {t('dids.mode.single', 'One DID')}
                </button>
                <button type="button" className={`btn btn-sm${mode === 'range' ? ' btn-primary' : ''}`} aria-pressed={mode === 'range'} onClick={() => setMode('range')}>
                  {t('dids.mode.range', 'A range')}
                </button>
              </div>
            )}
            <FormField label={isRange ? t('dids.field.first', 'First DID') : t('dids.field.did', 'DID')} htmlFor="did-number" required
              hint={t('dids.field.didHint', 'Up to 10 digits, no country code. Spaces and dashes are ignored.')}>
              <input id="did-number" className="form-input u-mono" value={did} maxLength={20} inputMode="tel"
                spellCheck={false} autoComplete="off" onChange={(e) => setDid(e.target.value)} />
            </FormField>
            {isRange && (
              <FormField label={t('dids.field.last', 'Last DID')} htmlFor="did-end" required
                hint={did.trim() && didEnd.trim()
                  ? count === null
                    ? t('dids.field.rangeBad', 'Same number of digits as the first, and not before it.')
                    : count > RANGE_MAX
                      ? t('dids.field.rangeMax', 'Too many: a range can add at most {{max}} at once.', { max: RANGE_MAX })
                      : count > CONFIRM_ABOVE
                        ? t('dids.field.rangeCountConfirm', '{{count}} DIDs. You will be asked to confirm.', { count })
                        : t('dids.field.rangeCount', '{{count}} DIDs', { count })
                  : t('dids.field.lastHint', 'Every number from the first to this one is added.')}>
                <input id="did-end" className="form-input u-mono" value={didEnd} maxLength={20} inputMode="tel"
                  spellCheck={false} autoComplete="off" onChange={(e) => setDidEnd(e.target.value)} />
              </FormField>
            )}
            <FormField label={t('dids.field.destination', 'Rings extension')} htmlFor="did-ext"
              hint={destination && !destinationKnown
                ? t('dids.field.notAnExtension', 'This number is not one of the PBX extensions (fine for a ring group or queue).')
                : t('dids.field.destinationHint', 'Pick an extension or type a number (3 to 5 digits). Leave empty to leave the DID unmapped.')}>
              <input id="did-ext" className="form-input u-mono" value={ext} maxLength={5} inputMode="numeric" list="did-extensions"
                spellCheck={false} autoComplete="off" onChange={(e) => setExt(e.target.value)} />
              <datalist id="did-extensions">
                {(options?.extensions ?? []).map((x) => <option key={x.ext} value={x.ext}>{x.name}</option>)}
              </datalist>
            </FormField>
          </FormSection>
        </form>
      </Modal>
      {confirmDialog}
    </Page>
  );
}

export default DidsPanel;
