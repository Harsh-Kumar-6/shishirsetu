import { useEffect, useState } from 'react';
import { getSession, onSession, signOut, type Session, type User } from './lib/auth';
import { clock, cx } from './lib/format';
import { useNow } from './lib/hooks';
import { useLiveStatus } from './lib/live';
import { ErrorBoundary } from './components/ErrorBoundary';
import { BackBtn, Wordmark } from './components/ui';
import { Control } from './views/Control';
import { Crew } from './views/Crew';
import { Desk } from './views/Desk';
import { Login } from './views/Login';
import { Refer } from './views/Refer';

type Tab = 'board' | 'desk' | 'refer' | 'crew';
type Theme = 'paper' | 'night';

const ROLE_LABEL = { ControlRoom: 'Control room', HospitalDesk: 'Hospital desk', Doctor: 'Doctor', Crew: 'Ambulance crew' } as const;

function tabsFor(u: User): { id: Tab; label: string }[] {
  if (u.roles.includes('ControlRoom')) return [{ id: 'board', label: 'District board' }, { id: 'refer', label: 'Refer a patient' }];
  if (u.roles.includes('HospitalDesk')) return [{ id: 'desk', label: 'Desk' }, { id: 'refer', label: 'Refer out' }];
  if (u.roles.includes('Doctor')) return [{ id: 'refer', label: 'Refer a patient' }];
  return [{ id: 'crew', label: 'My unit' }];
}

// Control rooms are dim; wards are bright. Per-viewer override is remembered.
function themeFor(u: User): Theme {
  try {
    const saved = localStorage.getItem(`shishirsetu.theme.${u.username}`);
    if (saved === 'paper' || saved === 'night') return saved;
  } catch {
    /* storage blocked */
  }
  return u.roles.includes('ControlRoom') ? 'night' : 'paper';
}

export default function App() {
  const [session, setSession] = useState<Session | null>(getSession());
  useEffect(() => onSession(setSession), []);
  useEffect(() => {
    document.documentElement.dataset.theme = session ? themeFor(session.user) : 'paper';
  }, [session]);
  if (!session) return <Login />;
  return <Shell user={session.user} />;
}

function Shell({ user }: { user: User }) {
  const tabs = tabsFor(user);
  const [tab, setTab] = useState<Tab>(tabs[0].id);
  const [tabHistory, setTabHistory] = useState<Tab[]>([]);
  const [theme, setTheme] = useState<Theme>(themeFor(user));
  const now = useNow(1000);
  const live = useLiveStatus();
  const role = user.roles.includes('ControlRoom') ? 'ControlRoom' : user.roles[0];

  useEffect(() => {
    window.history.replaceState({ tab: tabs[0].id }, '');
    const onPop = (e: PopStateEvent) => {
      const next = e.state?.tab as Tab | undefined;
      if (next && tabs.some((t) => t.id === next)) {
        setTab(next);
        setTabHistory((h) => (h[h.length - 1] === next ? h.slice(0, -1) : h));
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.username]);

  function navigateTab(next: Tab) {
    if (next === tab) return;
    setTabHistory((h) => [...h, tab]);
    setTab(next);
    window.history.pushState({ tab: next }, '');
  }

  function goBackTab() {
    setTabHistory((h) => {
      if (!h.length) return h;
      const prev = h[h.length - 1];
      setTab(prev);
      window.history.replaceState({ tab: prev }, '');
      return h.slice(0, -1);
    });
  }

  const prevTab = tabHistory.length ? tabs.find((t) => t.id === tabHistory[tabHistory.length - 1]) : undefined;

  function toggleTheme() {
    const next = theme === 'paper' ? 'night' : 'paper';
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(`shishirsetu.theme.${user.username}`, next);
    } catch {
      /* fine */
    }
  }

  return (
    <div className="min-h-dvh">
      <header className="border-b-2 border-ink">
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-x-8 gap-y-2 px-4 py-3 sm:px-6">
          <Wordmark />
          <nav className="flex gap-5" aria-label="Sections">
            {tabs.map((t) => (
              <button key={t.id} onClick={() => navigateTab(t.id)} aria-current={tab === t.id ? 'page' : undefined}
                className={cx('font-cond text-[15px] font-semibold', tab === t.id ? 'text-ink underline decoration-2 underline-offset-[18px]' : 'text-ink-3 hover:text-ink')}>
                {t.label}
              </button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-5 text-[13px]">
            <span className="label flex items-center gap-1.5" title={live === 'live' ? 'Live updates connected' : 'Live updates offline; refreshing every few seconds'}>
              <span className={cx('size-2 rounded-full', live === 'live' ? 'bg-free' : live === 'connecting' ? 'bg-held' : 'bg-ink-3')} />
              {live === 'live' ? 'Live' : live === 'connecting' ? 'Connecting' : 'Polling'}
            </span>
            <span className="num hidden text-ink-2 sm:inline" aria-label="Local time">{clock(now)}</span>
            <span className="text-ink-2">
              <span className="num text-ink">{user.username}</span>
              <span className="text-ink-3"> · {ROLE_LABEL[role]}{user.hospitalId ? ` · ${user.hospitalId}` : ''}</span>
            </span>
            <button onClick={toggleTheme} className="label hover:!text-ink" title="Switch light / dark">{theme === 'paper' ? 'Night' : 'Day'}</button>
            <button onClick={signOut} className="label hover:!text-ink">Sign out</button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-[1400px] px-4 py-8 sm:px-6">
        {prevTab && (
          <div className="mb-5">
            <BackBtn onClick={goBackTab} label={`Back to ${prevTab.label}`} />
          </div>
        )}
        <ErrorBoundary resetKey={tab}>
          {tab === 'board' && <Control />}
          {tab === 'desk' && user.hospitalId && <Desk hospitalId={user.hospitalId} />}
          {tab === 'refer' && <Refer user={user} />}
          {tab === 'crew' && <Crew username={user.username} />}
        </ErrorBoundary>
      </main>
    </div>
  );
}
