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

/** Admin → DIDs: the phone numbers that reach the PBX and the extension each one rings. */
export function DidsPanel() {
  const { t } = useTranslation();
  const [confirm, confirmDialog] = useConfirm();

  const [rows, setRows] = useState<DidRow[]>([]);
  const [options, setOptions] = useState<Options | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<DidRow | null>(null);
  const [did, setDid] = useState('');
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

  function openAdd() {
    setEditing(null);
    setDid('');
    setExt('');
    setFormError(null);
    setModalOpen(true);
  }

  function openEdit(row: DidRow) {
    setEditing(row);
    setDid(row.did);
    setExt(row.ext);
    setFormError(null);
    setModalOpen(true);
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const body = { did, ext };
      const res = editing
        ? await api<{ did: string }>(`/api/provisioning/dids/${editing.id}`, { method: 'PUT', body })
        : await api<{ did: string }>('/api/provisioning/dids', { method: 'POST', body });
      setModalOpen(false);
      setMessage({
        tone: 'success',
        text: editing
          ? t('dids.updated', 'DID {{did}} updated', { did: formatDid(res.did) })
          : t('dids.created', 'DID {{did}} added', { did: formatDid(res.did) }),
      });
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
      await api(`/api/provisioning/dids/${row.id}`, { method: 'DELETE' });
      setMessage({ tone: 'success', text: t('dids.deleted', 'DID {{did}} deleted', { did: formatDid(row.did) }) });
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
        title={editing ? t('dids.editTitle', 'Edit DID') : t('dids.addTitle', 'Add a DID')}
        icon={<PhoneIncoming size={16} />}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setModalOpen(false)} disabled={saving}>{t('common.cancel', 'Cancel')}</button>
            <button type="button" className="btn btn-primary" disabled={saving || !did.trim()} onClick={() => void save()}>
              {saving ? <Loader2 size={14} className="spinner" /> : editing ? <Save size={14} /> : <Plus size={14} />}
              {editing ? t('common.saveChanges', 'Save changes') : t('dids.create', 'Add DID')}
            </button>
          </>
        }
      >
        <form onSubmit={(e) => void save(e)} className="u-col u-gap-4">
          {formError && <Alert tone="error" onDismiss={() => setFormError(null)}>{formError}</Alert>}
          <FormSection title={t('dids.section', 'Number')} first>
            <FormField label={t('dids.field.did', 'DID')} htmlFor="did-number" required
              hint={t('dids.field.didHint', 'Up to 10 digits, no country code. Spaces and dashes are ignored.')}>
              <input id="did-number" className="form-input u-mono" value={did} maxLength={20} inputMode="tel"
                spellCheck={false} autoComplete="off" onChange={(e) => setDid(e.target.value)} />
            </FormField>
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
