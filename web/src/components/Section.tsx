import type { ComponentChildren, JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { BoardItem, BoardSnapshot, HumanOp, ItemKind } from '../../../src/core/types.js';
import { KIND_LABEL, ORIGIN_LABEL, STATUS_LABELS, itemsOfKind, labeled, statusLabel, topicName } from '../state.js';
import type { SendResult } from '../store.js';
import type { Actions } from './Board.js';

const FIELDS = ['text', 'detail', 'status', 'owner', 'due'] as const;
type Field = (typeof FIELDS)[number];
type Draft = Record<Field, string>;
type Fields = Partial<Draft>;

const EMPTY: Draft = { text: '', detail: '', status: '', owner: '', due: '' };

/** Status a new item gets when the user does not choose one (mirrors the server default). */
function defaultStatus(kind: ItemKind): string {
  return kind === 'topic' ? 'active' : (Object.keys(STATUS_LABELS[kind])[0] as string);
}

interface FormProps {
  title: string;
  kind: ItemKind;
  /** Values the form starts with. */
  initial: Draft;
  /** Values to diff against: only fields that differ are sent. */
  baseline: Draft;
  /** Item version the edit is based on. */
  version: number;
  makeOp(fields: Fields, baseVersion: number): HumanOp;
  send(op: HumanOp): Promise<SendResult>;
  onClose(): void;
}

/**
 * Add/edit form. Everything is captured when the form opens, so board updates arriving
 * meanwhile never touch the draft; a conflict only moves the base version forward.
 */
function ItemForm(props: FormProps): JSX.Element {
  const { kind, send, onClose } = props;
  const [baseline] = useState(props.baseline);
  const [draft, setDraft] = useState(props.initial);
  const [base, setBase] = useState(props.version);
  const [problem, setProblem] = useState<BoardItem | 'failed'>();
  const [busy, setBusy] = useState(false);
  const options = Object.entries(STATUS_LABELS[kind]);

  const bind = (field: Field) => ({
    value: draft[field],
    onInput: (event: Event) => setDraft({ ...draft, [field]: (event.currentTarget as HTMLInputElement).value }),
  });

  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    const fields: Fields = Object.fromEntries(
      FIELDS.filter((field) => draft[field] !== baseline[field]).map((field) => [field, draft[field]]),
    );
    if (Object.keys(fields).length === 0) return onClose();
    setBusy(true);
    const result = await send(props.makeOp(fields, base));
    setBusy(false);
    if (result.status === 'ok') onClose();
    else if (result.status === 'conflict') {
      setProblem(result.current);
      setBase(result.current.version);
    } else setProblem('failed');
  };

  return (
    <form class="item-form" aria-label={props.title} onSubmit={(event) => void submit(event)}>
      <label>
        内容
        <input {...bind('text')} />
      </label>
      <label>
        詳細
        <textarea rows={2} {...bind('detail')} />
      </label>
      {options.length > 1 && (
        <label>
          ステータス
          <select {...bind('status')}>
            {options.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}
      {kind === 'action_item' && (
        <>
          <label>
            担当
            <input {...bind('owner')} />
          </label>
          <label>
            期限
            <input {...bind('due')} />
          </label>
        </>
      )}
      {problem === 'failed' && <p role="alert">保存できませんでした。もう一度お試しください。</p>}
      {problem && problem !== 'failed' && (
        <p role="alert">
          他の人が先に更新しました。現在の内容: 「{problem.text}」（{statusLabel(kind, problem.status)}）
          。このまま保存すると、あなたの変更で上書きします。
        </p>
      )}
      <div class="item-actions">
        <button type="submit" disabled={busy || draft.text.trim() === ''}>
          保存
        </button>
        <button type="button" onClick={onClose}>
          キャンセル
        </button>
      </div>
    </form>
  );
}

interface RowProps {
  item: BoardItem;
  board: BoardSnapshot;
  fresh: boolean;
  canEdit: boolean;
  actions: Actions;
}

function ItemRow({ item, board, fresh, canEdit, actions }: RowProps): JSX.Element {
  const [editing, setEditing] = useState(false);
  const { id } = item;
  if (editing) {
    return (
      <li>
        <ItemForm
          title={`「${item.text}」を編集`}
          kind={item.kind}
          initial={item}
          baseline={item}
          version={item.version}
          makeOp={(fields, baseVersion) => ({ op: 'update', id, baseVersion, fields })}
          send={actions.send}
          onClose={() => setEditing(false)}
        />
      </li>
    );
  }
  const locked = item.lockedFields.length > 0;
  const remove = (): Promise<void> =>
    actions.quick({ op: 'delete', id, baseVersion: item.version }, (deleted) =>
      actions.notify({
        text: `「${item.text}」を削除しました`,
        action: {
          label: '元に戻す',
          run: () => void actions.quick({ op: 'restore', id, baseVersion: deleted.version }),
        },
      }),
    );
  return (
    <li class="item" aria-label={item.text} data-status={item.status} data-origin={item.origin}>
      <div class="item-main">
        <span class="chip">{statusLabel(item.kind, item.status)}</span>
        <span class="item-text">{item.text}</span>
        {fresh && <span class="badge badge-fresh">更新</span>}
      </div>
      <p class="detail">{item.detail}</p>
      <p class="meta">
        <span>{labeled('トピック', topicName(board, item.topicId))}</span>
        <span>{labeled('担当', item.owner)}</span>
        <span>{labeled('期限', item.due)}</span>
        <span>{ORIGIN_LABEL[item.origin]}</span>
        {locked && <span class="badge badge-lock">手動編集済み</span>}
      </p>
      {canEdit && (
        <div class="item-actions">
          <button type="button" onClick={() => setEditing(true)}>
            編集
          </button>
          <button type="button" onClick={() => void remove()}>
            削除
          </button>
          {locked && (
            <button
              type="button"
              onClick={() =>
                void actions.quick({ op: 'unlock', id, baseVersion: item.version, fields: item.lockedFields })
              }
            >
              AIに戻す
            </button>
          )}
        </div>
      )}
    </li>
  );
}

interface SectionProps {
  kind: ItemKind;
  board: BoardSnapshot;
  fresh: string[];
  canEdit: boolean;
  actions: Actions;
  children?: ComponentChildren;
}

export function Section({ kind, board, fresh, canEdit, actions, children }: SectionProps): JSX.Element {
  const [adding, setAdding] = useState(false);
  const items = itemsOfKind(board, kind);
  const label = KIND_LABEL[kind];
  return (
    <section class="card" aria-label={label} data-kind={kind}>
      <header>
        <h2>{label}</h2>
        <span class="count">{items.length}</span>
      </header>
      {children}
      <ul class="items">
        {items.map((item) => (
          <ItemRow
            key={item.id}
            item={item}
            board={board}
            fresh={fresh.includes(item.id)}
            canEdit={canEdit}
            actions={actions}
          />
        ))}
      </ul>
      {items.length === 0 && <p class="empty">まだありません</p>}
      {canEdit && !adding && (
        <button type="button" class="add" onClick={() => setAdding(true)}>
          追加
        </button>
      )}
      {adding && (
        <ItemForm
          title={`${label}を追加`}
          kind={kind}
          initial={{ ...EMPTY, status: defaultStatus(kind) }}
          baseline={{ ...EMPTY, status: defaultStatus(kind) }}
          version={0}
          makeOp={(fields) => ({ op: 'add', kind, ...fields }) as HumanOp}
          send={actions.send}
          onClose={() => setAdding(false)}
        />
      )}
    </section>
  );
}
