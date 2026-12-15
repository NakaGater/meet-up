import { Component, type JSX } from 'preact';
import { createApi, type Api } from '../api.js';
import type { Env } from '../env.js';
import { connectRealtime } from '../realtime.js';
import { parseRoute, type Route } from '../route.js';
import { createStore, type Store } from '../store.js';
import { BoardPage } from './Board.js';

export function App({ env }: { env: Env }): JSX.Element {
  const route = parseRoute(env.location.hash);
  return route ? <Meeting env={env} route={route} /> : <Landing />;
}

function Landing(): JSX.Element {
  return (
    <main class="landing">
      <h1>ライブ議事ボード</h1>
      <p>
        会議中の議論をAIがリアルタイムに整理し、決定事項・未決事項・アクションアイテムを全員で確認・編集できるボードです。
      </p>
      <p>会議ごとに発行された共有リンクからこのページを開いてください。</p>
    </main>
  );
}

interface MeetingProps {
  env: Env;
  route: Route;
}

/** Owns the store for one meeting: loads on mount, disconnects on unmount. */
class Meeting extends Component<MeetingProps> {
  private readonly api: Api;
  private readonly store: Store;

  constructor(props: MeetingProps) {
    super(props);
    const { env, route } = props;
    const url = `${env.config.wsUrl}?meetingId=${encodeURIComponent(route.meetingId)}&key=${encodeURIComponent(route.key)}`;
    this.api = createApi(env.fetch, env.config.apiBaseUrl, route.meetingId, route.key);
    this.store = createStore({
      api: this.api,
      connect: (handlers) => connectRealtime({ url, WebSocket: env.WebSocket, timers: env.timers, ...handlers }),
      timers: env.timers,
    });
  }

  override componentDidMount(): void {
    this.store.start();
  }

  override componentWillUnmount(): void {
    this.store.stop();
  }

  render(): JSX.Element {
    return <BoardPage env={this.props.env} api={this.api} store={this.store} />;
  }
}
