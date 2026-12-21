import { useCallback, useEffect, useMemo, useState } from 'react';
import { BookUser, PhoneCall, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api, messageOf } from '../lib/api';
import { useWebPhoneContext } from '../contexts/WebPhoneContext';
import { Alert, EmptyState, Loading, Page, SearchInput, Table, Toolbar } from './ui';

export interface ContactsPanelProps {
  /** Start a call to this number (fills the softphone dialer and opens it). */
  onDial?: (phone: string) => void;
}

interface PhonebookContact {
  name: string;
  extension: string;
  company: string;
  phone: string;
}

interface Phonebook {
  available: boolean;
  file: string;
  updated_at: string | null;
  contacts: PhonebookContact[];
  error?: string;
}

/**
 * Contacts: the PBX phonebook, read from the Digium phonebook file (global.xml) the phones
 * load. Read-only: whatever maintains that file stays in charge of it. Searched here, since
 * the whole book is one file.
 */
export function ContactsPanel({ onDial }: ContactsPanelProps) {
  const { t } = useTranslation();
  const { canConnect } = useWebPhoneContext();
  const [book, setBook] = useState<Phonebook | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setBook(await api<Phonebook>('/api/phonebook'));
    } catch (e) {
      setError(messageOf(e, t('contacts.loadError')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = book?.contacts ?? [];
    if (!q) return list;
    const digits = q.replace(/\D/g, '');
    return list.filter((c) =>
      c.name.toLowerCase().includes(q) || c.company.toLowerCase().includes(q)
      || c.extension.includes(q) || (digits && c.phone.replace(/\D/g, '').includes(digits)));
  }, [book, search]);

  return (
    <Page
      icon={BookUser}
      title={t('nav.contacts')}
      count={book?.contacts.length}
      actions={<button type="button" className="btn btn-ghost" onClick={() => void load()} disabled={loading}><RefreshCw size={14} /> {t('common.refresh', 'Refresh')}</button>}
      toolbar={
        <Toolbar
          search={<SearchInput value={search} onChange={setSearch} label={t('contacts.searchLabel', 'Search contacts')} placeholder={t('contacts.searchPlaceholder')} urlSync={false} />}
        />
      }
    >
      {error && <Alert tone="error">{error}</Alert>}
      {book && !book.available && <Alert tone="warning">{book.error}</Alert>}

      {loading && !book ? (
        <Loading label={t('contacts.loading')} />
      ) : (
        <Table
          framed
          caption={t('nav.contacts')}
          rows={rows}
          rowKey={(c, i) => `${c.extension || c.phone}-${i}`}
          empty={
            <EmptyState
              icon={BookUser}
              title={search.trim() ? t('contacts.noMatchesTitle', 'No matching contacts') : t('contacts.emptyTitle', 'No contacts yet')}
              description={search.trim() ? t('contacts.noMatches') : undefined}
            />
          }
          columns={[
            { key: 'name', header: t('fields.name'), primary: true, cell: (c) => <span className="u-semibold">{c.name}</span> },
            { key: 'ext', header: t('contacts.extension', 'Extension'), cell: (c) => <span className="u-mono" dir="ltr">{c.extension || c.phone}</span> },
            { key: 'company', header: t('contacts.company'), hideOnMobile: true, cell: (c) => c.company || '—' },
            {
              key: 'actions', header: t('common.actions', 'Actions'), align: 'end',
              cell: (c) => onDial && canConnect ? (
                <div className="u-row u-justify-end u-gap-1">
                  <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => onDial(c.phone)}
                    title={t('contacts.call', { name: c.name })} aria-label={t('contacts.call', { name: c.name })}><PhoneCall size={14} /></button>
                </div>
              ) : null,
            },
          ]}
        />
      )}
    </Page>
  );
}
