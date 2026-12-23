/**
 * The app: link → display name → meeting session (store) → shell (top bar, banners, view, side panel,
 * timeline, toasts, dialogs). Everything browser-specific comes in through `env`.
 */
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { toMarkdown } from '../../../src/core/view.js';
import { createApi, sleepOn } from '../api.js';
import type { Env } from '../env.js';
import { useKeyDown, useMount, useRestoreFocus, useStoreState } from '../hooks.js';
import { hasModifier, isTyping } from '../keys.js';
import { VIEW_LABEL } from '../labels.js';
import { createPrefs, nextTheme, resolveTheme, type Prefs } from '../prefs.js';
import { connectRealtime } from '../realtime.js';
import { WELCOME_PAGE, formatRoute, parseRoute, resolveView, type Route, type ViewName } from '../route.js';
import type { Access, Phase } from '../state.js';
import { createStore, type Store } from '../store.js';
import { useCtx, type Ctx, type DialogName, type MapViewProps, type Ui, type ViewProps } from './ctx.js';
import { lineage } from './focus/focus.js';
import { FocusView } from './focus/FocusView.js';
import { OutlineView } from './outline/OutlineView.js';
import { Panel } from './panel/Panel.js';
import { Banners } from './shell/Banners.js';
import { plansHref } from '../usage.js';
import { HelpDialog, NameDialog, ShareDialog } from './shell/dialogs.js';
import { NameForm } from './shell/NameForm.js';
import { Toasts } from './shell/Toasts.js';
import { TopBar } from './shell/TopBar.js';
import { Timeline } from './timeline/Timeline.js';
import { language, resolveLang, storedLang, storeLang, t } from '../i18n/lang.js';
import { Button } from '../ui/Button.js';

type MapComponent = (props: MapViewProps) => JSX.Element;

export interface AppProps {
  env: Env;
  /** The map canvas (injected so the shell does not depend on it). */
  MapView: MapComponent;
}

type Words = { title: string; text: string };

/** What is shown instead of the board, per phase ('ready' shows the board). */
const problemOf = (phase: Phase): Words | undefined => (t().app.problem as Partial<Record<Phase, Words>>)[phase];

/** Shown instead of the board while the key is refused: first a quiet retry, then an error with a way to try again (never the "not found" screen: the refusal may be temporary). */
const accessOf = (access: Access): Words | undefined => (t().app.access as Partial<Record<Access, Words>>)[access];

const DIALOG = { share: ShareDialog, help: HelpDialog, name: NameDialog } as const;

interface SessionProps extends AppProps {
  route: Route;
  prefs: Prefs;
}

function Shell({ env, MapView, route, prefs, store, ctx }: SessionProps & { store: Store; ctx: Ctx }): JSX.Element {
  const { model } = ctx;
  const state = store.getState();
  const [theme, setTheme] = useState(prefs.theme);
  const [dialog, setDialog] = useState<DialogName>('');
  const [timelineOpen, setTimelineOpen] = useState(prefs.timelineOpen);
  const main = useRef<HTMLElement>(null);
  const view = resolveView(route, prefs.view(), env.isPhone());
  // A closed card editor hands the keyboard back to its card (or, when the card is gone, to the view).
  const editedId = useRef(model.editing);
  if (model.editing !== '') editedId.current = model.editing;
  useRestoreFocus(model.editing !== '', () => {
    const card = [...document.querySelectorAll<HTMLElement>('[data-id]')].find((element) => element.getAttribute('data-id') === editedId.current && element.tabIndex >= 0);
    return card ?? main.current;
  });
  useEffect(() => {
    document.documentElement.dataset.theme = resolveTheme(theme, env.prefersDark());
  });
  const copy = (text: string, done: string): void => {
    env.clipboard.writeText(text).then(
      () => store.notify(done),
      () => store.notify(t().app.copyFailed, 'alert'),
    );
  };
  const link = `${env.location.href.split('#')[0]}${formatRoute({ meetingId: route.meetingId, key: route.key })}`;
  const ui: Ui = {
    // Offered where the host says which languages the person reads (the board's page does; the demo does not).
    language: env.languages && {
      current: language.getState(),
      choose(next) {
        storeLang(env.storage, next);
        language.set(next);
      },
    },
    view,
    setView(next) {
      prefs.setView(next);
      env.location.hash = formatRoute({ ...route, view: next });
    },
    theme,
    cycleTheme() {
      prefs.setTheme(nextTheme(theme));
      setTheme(nextTheme(theme));
    },
    dialog,
    openDialog: setDialog,
    timelineOpen,
    toggleTimeline() {
      prefs.setTimelineOpen(!timelineOpen);
      setTimelineOpen(!timelineOpen);
    },
    jump(id) {
      const issue = lineage(model, id).find((item) => item.kind === 'issue');
      store.select([id]);
      if (view === 'focus' && issue) store.pinFocus(issue.id);
    },
    copyMarkdown: () => copy(toMarkdown(model.meeting, model.view, t().markdown), t().app.markdownCopied),
    link,
    copyLink: () => copy(link, t().app.linkCopied),
    navigate(hash) {
      env.location.hash = hash;
    },
    rename(name) {
      prefs.setName(name);
      store.setName(name);
      setDialog('');
    },
  };
  const plain = new Map<string, () => void>([
    ['m', () => ui.setView('map')],
    ['f', () => ui.setView('focus')],
    ['o', () => ui.setView('outline')],
    ['i', () => store.togglePanel('inbox')],
    ['g', () => store.togglePanel('catchup')],
    ['t', () => store.togglePanel('transcript')],
    ['d', ui.cycleTheme],
    ['?', () => setDialog('help')],
  ]);
  useKeyDown((event) => {
    if (dialog !== '' || isTyping(event)) return;
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && key === 'z') {
      event.preventDefault();
      void (event.shiftKey ? store.redo() : store.undo());
    }
    if (!hasModifier(event)) plain.get(key)?.();
  });
  const views: Record<ViewName, (props: ViewProps) => JSX.Element> = { map: MapView, focus: FocusView, outline: OutlineView };
  const View = views[view];
  const Dialog = dialog && DIALOG[dialog];
  return (
    <div class="app">
      <button type="button" class="skip" onClick={() => (main.current as HTMLElement).focus()}>
        {t().app.skip}
      </button>
      <TopBar ctx={ctx} ui={ui} />
      <Banners ctx={ctx} plansUrl={plansHref(env.config.apiBaseUrl, 'board')} />
      <div class="main">
        <main id="view" tabIndex={-1} ref={main} aria-label={VIEW_LABEL[view]}>
          <View ctx={ctx} ui={ui} />
        </main>
        {state.panel && <Panel ctx={ctx} ui={ui} panel={state.panel} />}
      </div>
      <Timeline ctx={ctx} ui={ui} />
      <Toasts ctx={ctx} />
      {Dialog && <Dialog ctx={ctx} ui={ui} />}
    </div>
  );
}

function Session(props: SessionProps & { name: string }): JSX.Element {
  const { env, route, prefs } = props;
  const [store] = useState(() =>
    createStore({
      api: createApi(env.fetch, env.config.apiBaseUrl, route.meetingId, route.key, sleepOn(env.timers), env.random),
      connect: (handlers, name) =>
        connectRealtime({
          url: env.config.wsUrl,
          WebSocket: env.WebSocket,
          timers: env.timers,
          credentials: () => ({ meetingId: route.meetingId, key: route.key, name: name() }),
          ...handlers,
        }),
      timers: env.timers,
      now: env.now,
      frame: env.frame,
      random: env.random,
      name: props.name,
      dismissed: prefs.dismissed(),
      onDismiss: prefs.dismiss,
    }),
  );
  useMount(() => {
    store.start();
    return store.stop;
  });
  const state = useStoreState(store);
  const ctx = useCtx(store, { now: env.now, timers: env.timers });
  const refused = state.board ? undefined : accessOf(state.access);
  const problem = state.phase === 'loading' && refused ? refused : problemOf(state.phase);
  if (problem) {
    return (
      <main class="state">
        <h1>{problem.title}</h1>
        <p>{problem.text}</p>
        {(state.phase === 'error' || state.access === 'denied') && (
          <Button variant="primary" onClick={() => void store.refresh()}>
            {t().common.retry}
          </Button>
        )}
      </main>
    );
  }
  return <Shell {...props} store={store} ctx={ctx as Ctx} />;
}

function Meeting(props: AppProps & { route: Route }): JSX.Element {
  const { env, route } = props;
  const [prefs] = useState(() => createPrefs(env.storage, route.meetingId));
  const [name, setName] = useState(prefs.name);
  // The colour scheme applies from the first screen on (the shell keeps it up to date afterwards).
  useMount(() => {
    document.documentElement.dataset.theme = resolveTheme(prefs.theme(), env.prefersDark());
  });
  const join = (next: string): void => {
    prefs.setName(next);
    setName(next);
  };
  if (name === '') {
    return (
      <main class="state">
        <h1>{t().app.join}</h1>
        <NameForm title={t().app.nameFormTitle} initial="" submitLabel={t().app.joinSubmit} onSubmit={join} />
      </main>
    );
  }
  return <Session {...props} prefs={prefs} name={name} />;
}

export function App({ env, MapView }: AppProps): JSX.Element {
  const [hash, setHash] = useState(env.location.hash);
  // The language is settled before the first words are drawn.
  useState(() => language.set(resolveLang(storedLang(env.storage), env.languages?.() ?? [])));
  const lang = useStoreState(language);
  // A host that does not offer a language (the demo inside the landing page) keeps its own page's language and title.
  useEffect(() => {
    if (!env.languages) return;
    document.documentElement.lang = lang;
    document.title = t().app.title;
  }, [lang]);
  useMount(() => env.onHashChange(() => setHash(env.location.hash)));
  const route = parseRoute(hash);
  if (!route) {
    return (
      <main class="state">
        <h1>{t().app.badLinkTitle}</h1>
        <p>{t().app.badLinkText}</p>
        <p>
          <a {...WELCOME_PAGE}>{t().app.about}</a>
        </p>
      </main>
    );
  }
  // A different meeting or key starts over with a clean session.
  return <Meeting key={`${route.meetingId}/${route.key}`} env={env} MapView={MapView} route={route} />;
}
