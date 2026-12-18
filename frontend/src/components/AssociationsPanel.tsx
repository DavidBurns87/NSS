import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link2, Loader2, RefreshCw, Unlink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api, messageOf } from '../lib/api';
import {
  Alert, Badge, Dropdown, EmptyState, FormField, FormRow, FormSection,
  Loading, Modal, Page, SearchInput, Table, Toolbar, useConfirm,
} from './ui';

interface AssociationRow {
  ext: string;
  name: string;
  mac: string;
  line: number;
  type: string;
  description: string;
}

interface Options {
  extensions: { ext: string; name: string }[];
  phones: { mac: string; type: string; description: string; model: string; used_lines: { line: number; ext: string }[] }[];
  max_line: number;
}

interface Result { ext: string; mac: string; unlinked?: string[]; warnings: string[] }

export function AssociationsPanel({ tabs }: { tabs?: React.ReactNode }) {
  const { t } = useTranslation();
  const [confirm, confirmDialog] = useConfirm();

  const [rows, setRows] = useState<AssociationRow[]>([]);
  const [options, setOptions] = useState<Options | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState<{ tone: 'success' | 'warning' | 'error'; text: string } | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [ext, setExt] = useState('');
  const [mac, setMac] = useState('');
  const [line, setLine] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [list, opts] = await Promise.all([
        api<AssociationRow[]>('/api/provisioning/associations'),
        api<Options>('/api/provisioning/association-options'),
      ]);
      setRows(list);
      setOptions(opts);
    } catch (e) {
      setLoadError(messageOf(e, t('provisioning.assoc.loadFailed', 'Could not load associations')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) =>
      [r.mac, r.mac.replace(/:/g, ''), r.ext, r.name, r.type, r.description].some((v) => v.toLowerCase().includes(q)));
  }, [rows, search]);

  const phone = options?.phones.find((p) => p.mac === mac);
  const usedLines = new Set((phone?.used_lines ?? []).map((u) => u.line));
  const freeLines = Array.from({ length: options?.max_line ?? 4 }, (_, i) => i + 1).filter((n) => !usedLines.has(n));

  function choosePhone(next: string) {
    setMac(next);
    const p = options?.phones.find((x) => x.mac === next);
    const used = new Set((p?.used_lines ?? []).map((u) => u.line));
    const first = Array.from({ length: options?.max_line ?? 4 }, (_, i) => i + 1).find((n) => !used.has(n));
    setLine(first ? String(first) : '');
  }

  function openLink() {
    setFormError(null);
    setExt(options?.extensions[0]?.ext ?? '');
    setMac('');
    setLine('');
    setModalOpen(true);
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const res = await api<Result>('/api/provisioning/associations', { method: 'POST', body: { ext, mac, line: Number(line) } });
      setModalOpen(false);
      setMessage(res.warnings?.length
        ? { tone: 'warning', text: `${t('provisioning.savedWithWarnings', 'Saved, but:')} ${res.warnings.join(' ')}` }
        : { tone: 'success', text: t('provisioning.assoc.linked', 'Extension {{ext}} linked to {{mac}}', { ext: res.ext, mac: res.mac }) });
      await load();
    } catch (err) {
      setFormError(messageOf(err, t('provisioning.assoc.saveFailed', 'Could not link the extension')));
    } finally {
      setSaving(false);
    }
  }

  async function unlink(row: AssociationRow) {
    // Line 1 is the phone's primary line: PhoneManager frees the whole phone when it goes.
    const others = row.line === 1 ? rows.filter((r) => r.mac === row.mac && r.ext !== row.ext).map((r) => r.ext) : [];
    const ok = await confirm({
      title: t('provisioning.assoc.unlinkTitle', 'Unlink extension {{ext}}?', { ext: row.ext }),
      message: others.length
        ? t('provisioning.assoc.unlinkLine1', {
          defaultValue: '{{ext}} is on line 1 of {{mac}}, so unlinking it frees the phone and also unlinks {{others}}.',
          ext: row.ext, mac: row.mac, others: others.join(', '),
        })
        : t('provisioning.assoc.unlinkConfirm', { defaultValue: 'Unlink {{ext}} from {{mac}} (line {{line}})? The extension and the phone stay; only the link is removed.', ext: row.ext, mac: row.mac, line: row.line }),
      confirmLabel: t('provisioning.assoc.unlink', 'Unlink'),
      cancelLabel: t('common.cancel', 'Cancel'),
      tone: 'danger',
    });
    if (!ok) return;
    try {
      const res = await api<Result>(`/api/provisioning/associations/${row.ext}`, { method: 'DELETE' });
      const extra = (res.unlinked ?? []).filter((x) => x !== row.ext);
      const text = t('provisioning.assoc.unlinked', 'Extension {{ext}} unlinked from {{mac}}', { ext: row.ext, mac: row.mac })
        + (extra.length ? ` (${t('provisioning.assoc.alsoUnlinked', 'also unlinked')}: ${extra.join(', ')})` : '');
      setMessage(res.warnings?.length
        ? { tone: 'warning', text: `${text}. ${t('provisioning.deletedWithWarnings', 'But:')} ${res.warnings.join(' ')}` }
        : { tone: 'success', text });
      await load();
    } catch (err) {
      setMessage({ tone: 'error', text: messageOf(err, t('provisioning.assoc.unlinkFailed', 'Could not unlink the extension')) });
    }
  }

  const linkButton = (
    <button type="button" className="btn btn-primary" onClick={openLink} disabled={!options}>
      <Link2 size={14} /> {t('provisioning.assoc.add', 'Link extension')}
    </button>
  );

  const extOptions = (options?.extensions ?? []).map((x) => ({ value: x.ext, label: x.name ? `${x.ext} — ${x.name}` : x.ext }));
  const phoneOptions = (options?.phones ?? []).map((p) => {
    const lines = p.used_lines.length ? ` · ${t('provisioning.assoc.linesUsed', 'lines used')}: ${p.used_lines.map((u) => u.line).join(', ')}` : '';
    return { value: p.mac, label: `${p.mac} (${p.type}${p.model ? ` ${p.model}` : ''})${p.description ? ` — ${p.description}` : ''}${lines}` };
  });
  const lineOptions = freeLines.map((n) => ({ value: String(n), label: t('provisioning.line', 'line {{n}}', { n }) }));

  return (
    <Page
      icon={Link2}
      title={t('provisioning.title', 'Provisioning')}
      count={rows.length}
      tabs={tabs}
      actions={linkButton}
      toolbar={
        <Toolbar
          search={<SearchInput value={search} onChange={setSearch} label={t('provisioning.assoc.search', 'Search associations')} placeholder={t('provisioning.assoc.searchPlaceholder', 'MAC, extension, name or description')} urlSync={false} />}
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
        <Loading label={t('provisioning.assoc.loading', 'Loading associations…')} />
      ) : (
        <Table
          framed
          caption={t('provisioning.assoc.title', 'Associations')}
          rows={visible}
          rowKey={(r) => r.ext}
          empty={
            <EmptyState
              icon={Link2}
              title={search.trim() ? t('provisioning.assoc.noMatches', 'No matching associations') : t('provisioning.assoc.empty', 'No extensions are linked to a phone')}
              description={search.trim() ? undefined : t('provisioning.assoc.emptyHint', 'Link an extension to a phone and a line so the phone registers as that extension.')}
              action={search.trim() ? undefined : linkButton}
            />
          }
          columns={[
            {
              key: 'phone', header: t('provisioning.assoc.col.phone', 'Phone'), primary: true,
              cell: (r) => (
                <div className="u-row u-gap-2">
                  <span className="u-mono u-semibold">{r.mac}</span>
                  {r.type && <Badge tone="info">{r.type}</Badge>}
                </div>
              ),
            },
            { key: 'line', header: t('provisioning.assoc.col.line', 'Line'), cell: (r) => <span className="u-mono">{r.line}</span> },
            {
              key: 'ext', header: t('provisioning.assoc.col.extension', 'Extension'),
              cell: (r) => <span><span className="u-mono u-semibold">{r.ext}</span>{r.name ? <span className="u-fg-muted"> — {r.name}</span> : null}</span>,
            },
            { key: 'description', header: t('provisioning.assoc.col.description', 'Description'), hideOnMobile: true, cell: (r) => r.description || <span className="u-fg-muted">—</span> },
            {
              key: 'actions', header: t('common.actions', 'Actions'), align: 'end',
              cell: (r) => (
                <div className="u-row u-gap-1 u-justify-end">
                  <button type="button" className="btn btn-ghost btn-danger btn-sm btn-icon" onClick={() => void unlink(r)}
                    title={t('provisioning.assoc.unlink', 'Unlink')} aria-label={`${t('provisioning.assoc.unlink', 'Unlink')} ${r.ext}`}><Unlink size={14} /></button>
                </div>
              ),
            },
          ]}
        />
      )}

      <Modal
        open={modalOpen}
        onClose={() => !saving && setModalOpen(false)}
        title={t('provisioning.assoc.addTitle', 'Link an extension to a phone')}
        icon={<Link2 size={16} />}
        width="lg"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setModalOpen(false)} disabled={saving}>{t('common.cancel', 'Cancel')}</button>
            <button type="button" className="btn btn-primary" disabled={saving || !ext || !mac || !line} onClick={() => void save()}>
              {saving ? <Loader2 size={14} className="spinner" /> : <Link2 size={14} />}
              {t('provisioning.assoc.create', 'Link')}
            </button>
          </>
        }
      >
        <form onSubmit={(e) => void save(e)} className="u-col u-gap-4">
          {formError && <Alert tone="error" onDismiss={() => setFormError(null)}>{formError}</Alert>}
          <FormSection title={t('provisioning.assoc.section', 'Association')} first>
            {extOptions.length === 0 ? (
              <Alert tone="info">{t('provisioning.assoc.noFreeExtensions', 'Every extension is already linked to a phone.')}</Alert>
            ) : (
              <FormField label={t('provisioning.assoc.field.extension', 'Extension')} required hint={t('provisioning.assoc.field.extensionHint', 'Only extensions with no phone are listed')}>
                <Dropdown size="md" options={extOptions} value={ext} onChange={setExt} ariaLabel={t('provisioning.assoc.field.extension', 'Extension')} />
              </FormField>
            )}
            <FormRow>
              <FormField label={t('provisioning.assoc.field.phone', 'Phone')} required>
                <Dropdown size="md" options={phoneOptions} value={mac} onChange={choosePhone}
                  placeholder={t('provisioning.assoc.field.phonePlaceholder', 'Choose a phone')} ariaLabel={t('provisioning.assoc.field.phone', 'Phone')} />
              </FormField>
              <FormField label={t('provisioning.assoc.field.line', 'Line')} required
                hint={mac && freeLines.length === 0 ? t('provisioning.assoc.noFreeLines', 'Every line on this phone is in use') : t('provisioning.assoc.field.lineHint', 'Only free lines are listed')}>
                <Dropdown size="md" options={lineOptions} value={line} onChange={setLine} disabled={!mac || freeLines.length === 0}
                  placeholder={t('provisioning.assoc.field.linePlaceholder', 'Choose a line')} ariaLabel={t('provisioning.assoc.field.line', 'Line')} />
              </FormField>
            </FormRow>
          </FormSection>
        </form>
      </Modal>
      {confirmDialog}
    </Page>
  );
}

export default AssociationsPanel;
