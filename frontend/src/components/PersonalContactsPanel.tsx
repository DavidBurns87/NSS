import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, GripVertical, ListOrdered, Lock, Plus, Save, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getUser } from '../auth';
import { api, messageOf } from '../lib/api';
import { Alert, Badge, Card, Dropdown, EmptyState, Loading, Page } from './ui';
import '../styles/selfservice.css';

interface KeyEntry { first_name: string; last_name: string; organization: string; number: string }
interface Row extends KeyEntry { id: number }

interface Layout {
  model: string; supported: boolean; reason: string; family: 'digiump' | 'digium';
  keys: number; pages: number; location: 'main' | 'side'; reserved: number; perPage: number; max: number;
}

interface PhoneKeys {
  extension: string; phone_ext: string; mac: string; type: string; layout: Layout;
  lines: { ext: string; name: string }[];
  blf_enabled: boolean; imported: boolean; default_organization: string;
  entries: KeyEntry[]; warnings: string[];
}

interface SaveOutcome { saved: boolean; applied: boolean; problems: string[] }
interface Phonebook { contacts: { name: string; extension: string; company: string; phone: string }[] }
interface KeyPhone { ext: string; name: string; model: string }

let nextId = 1;
const toRows = (entries: KeyEntry[]): Row[] => entries.map((e) => ({ ...e, id: nextId++ }));
const strip = (rows: Row[]): KeyEntry[] => rows.map(({ id: _id, ...e }) => e);

/**
 * Work → Personal Contacts: the BLF keys of the signed-in user's own phone. Drag a key (or use
 * the arrows) to put it where it should sit; Save writes the phone's files and tells Asterisk to
 * reconfigure that phone. The phone's lines hold the first keys of every page, so the rows below
 * only show the free ones, page after page.
 */
export function PersonalContactsPanel() {
  const { t } = useTranslation();
  const isAdmin = getUser()?.role === 'admin';
  const [target, setTarget] = useState<string>('');
  const [phones, setPhones] = useState<KeyPhone[]>([]);
  const [data, setData] = useState<PhoneKeys | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [base, setBase] = useState('[]');
  const [book, setBook] = useState<Phonebook['contacts']>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [dragId, setDragId] = useState<number | null>(null);
  const [overId, setOverId] = useState<number | null>(null);
  const lastRow = useRef<HTMLDivElement>(null);

  const load = useCallback(async (ext: string) => {
    setLoading(true);
    setError(null);
    try {
      const d = await api<PhoneKeys>(`/api/me/phone-keys${ext ? `?ext=${encodeURIComponent(ext)}` : ''}`);
      setData(d);
      const r = toRows(d.entries);
      setRows(r);
      setBase(JSON.stringify(strip(r)));
    } catch (e) {
      setData(null);
      setError(messageOf(e, t('phoneKeys.loadError', 'Could not load your keys.')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(target); }, [target, load]);
  useEffect(() => {
    api<Phonebook>('/api/phonebook').then((b) => setBook(b.contacts)).catch(() => undefined);
    if (isAdmin) api<KeyPhone[]>('/api/me/phone-keys/phones').then(setPhones).catch(() => undefined);
  }, [isAdmin]);

  const layout = data?.layout;
  const dirty = JSON.stringify(strip(rows)) !== base;
  const full = !!layout && rows.length >= layout.max;
  const patch = (id: number, p: Partial<KeyEntry>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...p } : r)));

  const move = (from: number, to: number) => {
    if (from === to || to < 0 || to >= rows.length) return;
    const next = [...rows];
    const [x] = next.splice(from, 1);
    next.splice(to, 0, x);
    setRows(next);
  };
  const drop = (targetId: number) => {
    if (dragId === null || dragId === targetId) return;
    move(rows.findIndex((r) => r.id === dragId), rows.findIndex((r) => r.id === targetId));
  };

  const add = (e: KeyEntry) => {
    if (full) return;
    setRows((rs) => [...rs, ...toRows([e])]);
    setOutcome(null);
    window.setTimeout(() => lastRow.current?.scrollIntoView({ block: 'nearest' }), 0);
  };
  const addBlank = () => add({ first_name: '', last_name: '', organization: data?.default_organization ?? '', number: '' });
  const addFromBook = (i: string) => {
    const c = book[Number(i)];
    if (!c) return;
    // PhoneManager split a name on its first space: "Front Desk" -> Front / Desk.
    const m = /^(\S+)\s+(.+)$/.exec(c.name.trim());
    add({ first_name: m ? m[1] : c.name, last_name: m ? m[2] : '', organization: c.company || data?.default_organization || '', number: (c.extension || c.phone).replace(/\D/g, '') });
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    setOutcome(null);
    try {
      const out = await api<SaveOutcome>(`/api/me/phone-keys${target ? `?ext=${encodeURIComponent(target)}` : ''}`, { method: 'PUT', body: { entries: strip(rows) } });
      setOutcome(out);
      if (out.saved) setBase(JSON.stringify(strip(rows)));
    } catch (e) {
      setError(messageOf(e, t('phoneKeys.saveError', 'Could not save your keys.')));
    } finally {
      setSaving(false);
    }
  };

  const bookOptions = useMemo(
    () => book.map((c, i) => ({ value: String(i), label: `${c.name} (${c.extension || c.phone})${c.company ? ` — ${c.company}` : ''}` })),
    [book],
  );

  const lineText = data ? data.lines.map((l, i) => `${t('phoneKeys.line', 'Line')} ${i + 1}: ${l.ext}`).join(' · ') : '';

  return (
    <Page
      icon={ListOrdered}
      title={t('nav.phoneKeys', 'Personal Contacts')}
      actions={
        <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving || !dirty || !layout?.supported}>
          <Save size={14} /> {saving ? t('common.saving', 'Saving…') : t('common.save', 'Save')}
        </button>
      }
    >
      {error && <Alert tone="error" onDismiss={() => setError(null)}>{error}</Alert>}
      {outcome?.saved && outcome.applied && <Alert tone="success" onDismiss={() => setOutcome(null)}>{t('phoneKeys.applied', 'Saved. The phone is being updated now.')}</Alert>}
      {outcome?.saved && !outcome.applied && (
        <Alert tone="warning" onDismiss={() => setOutcome(null)}>
          {t('phoneKeys.notApplied', 'Saved, but Asterisk could not update the phone: {{why}}. Save again to retry.', { why: outcome.problems.join('; ') })}
        </Alert>
      )}
      {outcome && !outcome.saved && (
        <Alert tone="error" onDismiss={() => setOutcome(null)}>
          {t('phoneKeys.notWritten', 'Your list was stored but the phone files could not be written: {{why}}. Ask an administrator, then save again.', { why: outcome.problems.join('; ') })}
        </Alert>
      )}

      {isAdmin && (
        <Card icon={ListOrdered} title={t('phoneKeys.whose', 'Phone')} description={t('phoneKeys.whoseDesc', 'As an admin you can open any Digium phone.')}>
          <Dropdown
            size="md"
            value={target || data?.extension || ''}
            onChange={setTarget}
            ariaLabel={t('phoneKeys.whose', 'Phone')}
            searchable
            options={[
              ...(getUser()?.extension ? [{ value: getUser()!.extension as string, label: t('phoneKeys.mine', 'My phone ({{ext}})', { ext: getUser()!.extension }) }] : []),
              ...phones.filter((p) => p.ext !== getUser()?.extension).map((p) => ({ value: p.ext, label: `${p.ext} — ${p.name} (${p.model})` })),
            ]}
          />
        </Card>
      )}

      {loading && !data ? <Loading label={t('phoneKeys.loading', 'Loading your keys')} /> : null}

      {data && layout && !layout.supported && <Alert tone="info">{layout.reason}</Alert>}
      {data && layout?.supported && (
        <>
          {!data.blf_enabled && (
            <Alert tone="warning">{t('phoneKeys.blfOff', 'BLF is switched off for this phone, so it will not show these keys until an administrator turns it on in Provisioning.')}</Alert>
          )}
          {data.imported && rows.length > 0 && !dirty && (
            <Alert tone="info">{t('phoneKeys.imported', 'These are the keys the phone has now. Saving writes them from here.')}</Alert>
          )}
          {data.warnings.map((w) => <Alert key={w} tone="warning">{w}</Alert>)}

          <div className="ss-keys-head">
            <Badge tone="primary">{layout.model}</Badge>
            <span>{t('phoneKeys.capacity', '{{free}} free keys a page, up to {{pages}} page(s): {{used}} of {{max}} used', { free: layout.perPage, pages: layout.pages, used: rows.length, max: layout.max })}</span>
          </div>

          {rows.length === 0 ? (
            <EmptyState icon={ListOrdered} title={t('phoneKeys.empty', 'No keys yet')} description={t('phoneKeys.emptyDesc', 'Add a person from the company contacts, or add a blank key.')} />
          ) : (
            <div className="ss-keys" role="list" aria-label={t('nav.phoneKeys', 'Personal Contacts')}>
              {rows.map((r, i) => {
                const page = Math.floor(i / layout.perPage) + 1;
                const key = layout.reserved + (i % layout.perPage);
                const first = i % layout.perPage === 0;
                return (
                  <div key={r.id}>
                    {first && (
                      <div className="ss-page">
                        <strong>{t('phoneKeys.page', 'Page {{n}}', { n: page })}</strong>
                        {layout.reserved > 0 && <span className="ss-lock"><Lock size={12} /> {t('phoneKeys.lineKeys', 'Keys 1–{{n}}: {{lines}}', { n: layout.reserved, lines: lineText })}</span>}
                      </div>
                    )}
                    <div
                      ref={i === rows.length - 1 ? lastRow : undefined}
                      role="listitem"
                      className={`ss-key${dragId === r.id ? ' is-dragging' : ''}${overId === r.id && dragId !== r.id ? ' is-over' : ''}`}
                      draggable
                      onDragStart={(e) => { setDragId(r.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(r.id)); }}
                      onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOverId(r.id); }}
                      onDragLeave={() => setOverId((o) => (o === r.id ? null : o))}
                      onDrop={(e) => { e.preventDefault(); drop(r.id); setDragId(null); setOverId(null); }}
                      onDragEnd={() => { setDragId(null); setOverId(null); }}
                    >
                      <span className="ss-key-grip" aria-hidden="true"><GripVertical size={16} /></span>
                      <span className="ss-key-no u-mono" title={t('phoneKeys.keyNo', 'Key {{n}}', { n: key + 1 })}>{key + 1}</span>
                      <input className="form-input" aria-label={t('phoneKeys.first', 'First name')} placeholder={t('phoneKeys.first', 'First name')} maxLength={64}
                        value={r.first_name} onChange={(e) => patch(r.id, { first_name: e.target.value })} />
                      <input className="form-input" aria-label={t('phoneKeys.last', 'Last name')} placeholder={t('phoneKeys.last', 'Last name')} maxLength={64}
                        value={r.last_name} onChange={(e) => patch(r.id, { last_name: e.target.value })} />
                      <input className="form-input" aria-label={t('phoneKeys.company', 'Company')} placeholder={t('phoneKeys.company', 'Company')} maxLength={100}
                        value={r.organization} onChange={(e) => patch(r.id, { organization: e.target.value })} />
                      <input className="form-input ss-key-num" dir="ltr" inputMode="numeric" aria-label={t('phoneKeys.number', 'Number')} placeholder={t('phoneKeys.number', 'Number')} maxLength={15}
                        value={r.number} onChange={(e) => patch(r.id, { number: e.target.value.replace(/\D/g, '') })} />
                      <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={i === 0} onClick={() => move(i, i - 1)}
                        aria-label={t('phoneKeys.up', 'Move up')} title={t('phoneKeys.up', 'Move up')}><ChevronUp size={14} /></button>
                      <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={i === rows.length - 1} onClick={() => move(i, i + 1)}
                        aria-label={t('phoneKeys.down', 'Move down')} title={t('phoneKeys.down', 'Move down')}><ChevronDown size={14} /></button>
                      <button type="button" className="btn btn-ghost btn-sm btn-icon btn-danger" onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}
                        aria-label={t('phoneKeys.remove', 'Remove key {{n}}', { n: key + 1 })} title={t('common.delete', 'Delete')}><Trash2 size={14} /></button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="ss-add ss-keys-add">
            <div className="ss-keys-pick">
              <Dropdown
                size="md"
                value=""
                onChange={addFromBook}
                ariaLabel={t('phoneKeys.addFromContacts', 'Add from company contacts')}
                placeholder={t('phoneKeys.addFromContacts', 'Add from company contacts')}
                searchable
                disabled={full || bookOptions.length === 0}
                options={bookOptions}
              />
            </div>
            <button type="button" className="btn" onClick={addBlank} disabled={full}><Plus size={14} /> {t('phoneKeys.addBlank', 'Add a blank key')}</button>
            {full && <span className="ss-lock">{t('phoneKeys.full', 'This phone is full.')}</span>}
          </div>
        </>
      )}
    </Page>
  );
}
