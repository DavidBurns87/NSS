import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, Download, Forward, Inbox, PhoneCall, RefreshCw, Trash2, Voicemail } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../auth';
import { api, messageOf } from '../lib/api';
import { useWebPhoneContext } from '../contexts/WebPhoneContext';
import { Alert, Badge, Checkbox, Dropdown, EmptyState, FormField, Loading, Modal, Page, Table, Tabs, useConfirm } from './ui';
import '../styles/selfservice.css';

type Folder = 'INBOX' | 'Old';

interface Message {
  id: number;
  folder: Folder;
  caller: string;
  caller_name: string;
  caller_number: string;
  date: string;
  duration: number;
  playable: boolean;
  urgent: boolean;
}

interface VoicemailList {
  allowed: boolean;
  mailbox: string | null;
  counts: Record<Folder, number>;
  folder: Folder;
  messages: Message[];
}

interface Mailbox { mailbox: string; name: string }

export interface VoicemailPanelProps {
  /** Start a call to this number (fills the softphone dialer and opens it). */
  onDial?: (phone: string) => void;
}

const mmss = (secs: number) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;

/** Plays one message: the audio is fetched with the sign-in (no token in a URL) and played from a blob. */
function MessagePlayer({ folder, id, label }: { folder: Folder; id: number; label: string }) {
  const { t } = useTranslation();
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    (async () => {
      try {
        const res = await fetchWithAuth(`/api/me/voicemail/${folder}/${id}/audio`);
        if (!res.ok) throw new Error(String(res.status));
        url = URL.createObjectURL(await res.blob());
        if (!cancelled) setSrc(url);
      } catch {
        if (!cancelled) setError(true);
      }
    })();
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [folder, id]);

  if (error) return <span className="u-muted">{t('voicemail.playError', 'Could not load this message.')}</span>;
  if (!src) return <Loading label={t('voicemail.loadingAudio', 'Loading message')} />;
  return <audio className="ss-audio" controls autoPlay src={src} aria-label={label}><track kind="captions" /></audio>;
}

/**
 * Work → Voicemail: the signed-in user's own mailbox, read from Asterisk's spool. Play,
 * save to / back from the Saved folder, forward to another mailbox, download and delete.
 */
export function VoicemailPanel({ onDial }: VoicemailPanelProps) {
  const { t } = useTranslation();
  const { canConnect } = useWebPhoneContext();
  const [confirm, confirmDialog] = useConfirm();

  const [folder, setFolder] = useState<Folder>('INBOX');
  const [data, setData] = useState<VoicemailList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [playing, setPlaying] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const [fwdOpen, setFwdOpen] = useState(false);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [fwdTarget, setFwdTarget] = useState('');
  const [fwdError, setFwdError] = useState<string | null>(null);
  const folderRef = useRef(folder);
  useEffect(() => { folderRef.current = folder; }, [folder]);

  const load = useCallback(async (f: Folder) => {
    setLoading(true);
    setError(null);
    try {
      const d = await api<VoicemailList>(`/api/me/voicemail?folder=${f}`);
      if (folderRef.current === f) {
        setData(d);
        setSelected(new Set());
        setPlaying(null);
      }
    } catch (e) {
      setError(messageOf(e, t('voicemail.loadError', 'Could not load your voicemail.')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(folder); }, [folder, load]);

  const messages = useMemo(() => data?.messages ?? [], [data]);
  const allSelected = messages.length > 0 && selected.size === messages.length;
  const toggle = (id: number, on: boolean) => setSelected((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  const ids = [...selected];

  const act = async (path: string, body: Record<string, unknown>, done: string) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/me/voicemail/${path}`, { method: 'POST', body: { folder, ...body } });
      setNotice(done);
      await load(folder);
    } catch (e) {
      setError(messageOf(e, t('voicemail.actionError', 'That did not work.')));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const remove = async (targets: number[]) => {
    const ok = await confirm({
      title: t('voicemail.deleteTitle', 'Delete voicemail?'),
      message: t('voicemail.deleteBody', { count: targets.length, defaultValue: 'Delete {{count}} message(s)? This cannot be undone.' }),
      confirmLabel: t('common.delete', 'Delete'),
      tone: 'danger',
    });
    if (ok) await act('delete', { ids: targets }, t('voicemail.deleted', 'Deleted.')).catch(() => undefined);
  };

  const move = (targets: number[]) => {
    const to: Folder = folder === 'INBOX' ? 'Old' : 'INBOX';
    return act('move', { ids: targets, target: to },
      to === 'Old' ? t('voicemail.saved', 'Moved to Saved.') : t('voicemail.restored', 'Moved to Inbox.')).catch(() => undefined);
  };

  const openForward = async () => {
    setFwdError(null);
    setFwdTarget('');
    setFwdOpen(true);
    try {
      setMailboxes(await api<Mailbox[]>('/api/me/voicemail/mailboxes'));
    } catch (e) {
      setFwdError(messageOf(e, t('voicemail.mailboxesError', 'Could not load the mailboxes.')));
    }
  };

  const forward = async () => {
    if (!fwdTarget) { setFwdError(t('voicemail.pickMailbox', 'Choose a mailbox.')); return; }
    try {
      await act('forward', { ids, mailbox: fwdTarget }, t('voicemail.forwarded', 'Forwarded.'));
      setFwdOpen(false);
    } catch (e) {
      setFwdError(messageOf(e, t('voicemail.actionError', 'That did not work.')));
    }
  };

  const download = async (m: Message) => {
    try {
      const res = await fetchWithAuth(`/api/me/voicemail/${m.folder}/${m.id}/audio`);
      if (!res.ok) throw new Error(String(res.status));
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = `voicemail-${m.caller_number || m.id}-${m.date.slice(0, 10)}.wav`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError(t('voicemail.playError', 'Could not load this message.'));
    }
  };

  const counts = data?.counts ?? { INBOX: 0, Old: 0 };
  const moveLabel = folder === 'INBOX' ? t('voicemail.save', 'Save') : t('voicemail.moveToInbox', 'Move to Inbox');
  const MoveIcon = folder === 'INBOX' ? Archive : Inbox;

  return (
    <Page
      icon={Voicemail}
      title={t('nav.voicemail', 'Voicemail')}
      tabs={
        <Tabs
          ariaLabel={t('nav.voicemail', 'Voicemail')}
          active={folder}
          onChange={(k) => setFolder(k as Folder)}
          tabs={[
            { key: 'INBOX', label: t('voicemail.inbox', 'Inbox'), icon: <Inbox size={14} />, count: counts.INBOX },
            { key: 'Old', label: t('voicemail.savedFolder', 'Saved'), icon: <Archive size={14} />, count: counts.Old },
          ]}
        />
      }
      actions={<button type="button" className="btn btn-ghost" onClick={() => void load(folder)} disabled={loading}><RefreshCw size={14} /> {t('common.refresh', 'Refresh')}</button>}
    >
      {error && <Alert tone="error" onDismiss={() => setError(null)}>{error}</Alert>}
      {notice && <Alert tone="success" onDismiss={() => setNotice(null)}>{notice}</Alert>}
      {data && !data.allowed && <Alert tone="warning">{t('voicemail.notEnabled', 'Voicemail is not enabled for your extension. Ask an administrator.')}</Alert>}

      {selected.size > 0 && (
        <div className="ss-bulk" role="toolbar" aria-label={t('voicemail.selected', 'Selected messages')}>
          <span className="u-semibold">{t('voicemail.selectedCount', { count: selected.size, defaultValue: '{{count}} selected' })}</span>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void move(ids)}><MoveIcon size={14} /> {moveLabel}</button>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void openForward()}><Forward size={14} /> {t('voicemail.forward', 'Forward')}</button>
          <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void remove(ids)}><Trash2 size={14} /> {t('common.delete', 'Delete')}</button>
        </div>
      )}

      {loading && !data ? (
        <Loading label={t('voicemail.loading', 'Loading voicemail')} />
      ) : (
        <Table
          framed
          caption={t('nav.voicemail', 'Voicemail')}
          rows={messages}
          rowKey={(m) => m.id}
          rowClassName={(m) => (playing === m.id ? 'ss-row-playing' : undefined)}
          empty={<EmptyState icon={Voicemail} title={folder === 'INBOX' ? t('voicemail.emptyInbox', 'No messages in your Inbox') : t('voicemail.emptySaved', 'No saved messages')} />}
          columns={[
            {
              key: 'select',
              header: <Checkbox checked={allSelected} indeterminate={selected.size > 0} onChange={(on) => setSelected(on ? new Set(messages.map((m) => m.id)) : new Set())} ariaLabel={t('voicemail.selectAll', 'Select all')} />,
              label: t('voicemail.select', 'Select'),
              width: '2.5rem',
              cell: (m) => <Checkbox checked={selected.has(m.id)} onChange={(on) => toggle(m.id, on)} ariaLabel={t('voicemail.selectOne', { caller: m.caller || m.id, defaultValue: 'Select message from {{caller}}' })} />,
            },
            {
              key: 'from', header: t('voicemail.from', 'From'), primary: true,
              cell: (m) => (
                <div className="ss-from">
                  <span className="u-semibold">{m.caller_name || m.caller_number || t('voicemail.unknown', 'Unknown caller')}</span>
                  {m.caller_name && m.caller_number && <span className="u-mono u-muted" dir="ltr">{m.caller_number}</span>}
                  {m.urgent && <Badge tone="danger">{t('voicemail.urgent', 'Urgent')}</Badge>}
                </div>
              ),
            },
            { key: 'date', header: t('voicemail.date', 'Date'), cell: (m) => <span className="u-mono" dir="ltr">{m.date || '—'}</span> },
            { key: 'len', header: t('voicemail.length', 'Length'), hideOnMobile: true, cell: (m) => <span className="u-mono" dir="ltr">{mmss(m.duration)}</span> },
            {
              key: 'play', header: t('voicemail.message', 'Message'),
              cell: (m) => {
                if (!m.playable) return <span className="u-muted">{t('voicemail.notPlayable', 'No playable audio')}</span>;
                if (playing === m.id) return <MessagePlayer folder={m.folder} id={m.id} label={m.caller || String(m.id)} />;
                return <button type="button" className="btn btn-sm" onClick={() => setPlaying(m.id)}>{t('voicemail.play', 'Play')}</button>;
              },
            },
            {
              key: 'actions', header: t('common.actions', 'Actions'), align: 'end',
              cell: (m) => (
                <div className="u-row u-justify-end u-gap-1">
                  {onDial && canConnect && m.caller_number && (
                    <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => onDial(m.caller_number)}
                      title={t('voicemail.callBack', 'Call back')} aria-label={t('voicemail.callBack', 'Call back')}><PhoneCall size={14} /></button>
                  )}
                  {m.playable && (
                    <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => void download(m)}
                      title={t('voicemail.download', 'Download')} aria-label={t('voicemail.download', 'Download')}><Download size={14} /></button>
                  )}
                  <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={busy} onClick={() => void move([m.id])}
                    title={moveLabel} aria-label={moveLabel}><MoveIcon size={14} /></button>
                  <button type="button" className="btn btn-ghost btn-sm btn-icon btn-danger" disabled={busy} onClick={() => void remove([m.id])}
                    title={t('common.delete', 'Delete')} aria-label={t('common.delete', 'Delete')}><Trash2 size={14} /></button>
                </div>
              ),
            },
          ]}
        />
      )}

      <Modal
        open={fwdOpen}
        onClose={() => !busy && setFwdOpen(false)}
        icon={<Forward size={16} />}
        title={t('voicemail.forwardTitle', 'Forward voicemail')}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setFwdOpen(false)} disabled={busy}>{t('common.cancel', 'Cancel')}</button>
            <button type="button" className="btn btn-primary" onClick={() => void forward()} disabled={busy || !fwdTarget}>{t('voicemail.forward', 'Forward')}</button>
          </>
        }
      >
        {fwdError && <Alert tone="error" onDismiss={() => setFwdError(null)}>{fwdError}</Alert>}
        <FormField label={t('voicemail.forwardTo', 'Forward to')} hint={t('voicemail.forwardHint', 'A copy goes to that mailbox’s Inbox. Yours stays where it is.')}>
          <Dropdown
            size="md"
            value={fwdTarget}
            onChange={setFwdTarget}
            ariaLabel={t('voicemail.forwardTo', 'Forward to')}
            placeholder={t('voicemail.chooseMailbox', 'Choose a mailbox')}
            searchable
            options={mailboxes.map((m) => ({ value: m.mailbox, label: `${m.name} (${m.mailbox})` }))}
          />
        </FormField>
      </Modal>
      {confirmDialog}
    </Page>
  );
}
