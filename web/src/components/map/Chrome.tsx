/**
 * Everything that floats above the canvas: the tool rail, zoom controls, the live-follow toggle, the legend of
 * line types, the bar of the current selection and the two small dialogs (pick a relation type / a relation's details).
 */
import type { JSX } from 'preact';
import { useRef } from 'preact/hooks';
import type { BoardItem, LinkType } from '../../../../src/core/types.js';
import { useMount } from '../../hooks.js';
import type { Point } from '../../map/layout.js';
import { AddForm, CHILD_KINDS } from '../outline/AddForm.js';
import { CardToolbar, Evidence, Stamps } from '../cards/parts.js';
import type { Ctx } from '../ctx.js';
import { LinkIcon, LiveIcon, MinusIcon, NoteIcon, PlusIcon, RedoIcon, TrashIcon, UndoIcon } from '../icons.js';
import { C } from './cls.js';
import { LINK_TYPES, linkLabel, linkSentence } from './links.js';

/** CSS position of something pinned to a canvas point. */
export function pinStyle(at: Point): { left: string; top: string } {
  return { left: `${at.x}px`, top: `${at.y}px` };
}

export type Tool = 'select' | 'hand' | 'note' | 'connect';

const CursorIcon = (
  <svg class={C.icon} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 2l9.5 4.6-4 1.5-1.6 4z" />
  </svg>
);
const HandIcon = (
  <svg class={C.icon} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.5 8V3.6a1 1 0 012 0V7.5m0-.5V2.9a1 1 0 012 0V7.5m0-.4V4a1 1 0 012 0v5.2c0 2.7-1.6 4.5-4 4.5-1.9 0-2.9-.8-3.8-2.4L3 8.8a1 1 0 011.7-1L5.5 9" />
  </svg>
);
const FitIcon = (
  <svg class={C.icon} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M2.5 6V2.5H6M10 2.5h3.500V6M13.5 10v3.500H10M6 13.5H2.5V10" />
  </svg>
);

/** [tool, name, key, icon, needs edit rights]. */
const TOOLS: ReadonlyArray<readonly [Tool, string, string, JSX.Element, boolean]> = [
  ['select', '選択', 'V', CursorIcon, false],
  ['hand', '手のひら', 'H', HandIcon, false],
  ['note', '付箋', 'N', NoteIcon, true],
  ['connect', '線', 'C', LinkIcon, true],
];

export const TOOL_HINT: Record<Tool, string> = {
  select: '',
  hand: '',
  note: '付箋を置く場所をクリックしてください（Esc で中止）',
  connect: 'つなぐ元のカードをクリックしてください（Esc で中止）',
};
export const CONNECT_TARGET_HINT = 'つなぐ先のカードをクリックしてください（Esc で中止）';

export interface ToolsProps {
  tool: Tool;
  /** False while replaying: only the navigation tools are offered. */
  editable: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onTool: (tool: Tool) => void;
  onUndo: () => void;
  onRedo: () => void;
}

export function Tools({ tool, editable, canUndo, canRedo, onTool, onUndo, onRedo }: ToolsProps): JSX.Element {
  return (
    <div class={C.tools} role="toolbar" aria-label="マップの道具" aria-orientation="vertical">
      {TOOLS.filter(([, , , , edits]) => editable || !edits).map(([id, name, key, icon]) => (
        <button type="button" aria-label={name} aria-pressed={tool === id} title={`${name}（${key}）`} onClick={() => onTool(id)}>
          {icon}
        </button>
      ))}
      {editable && (
        <>
          <i class={C.sep} />
          <button type="button" aria-label="元に戻す" title="元に戻す（Ctrl+Z）" disabled={!canUndo} onClick={onUndo}>
            {UndoIcon}
          </button>
          <button type="button" aria-label="やり直す" title="やり直す（Ctrl+Shift+Z）" disabled={!canRedo} onClick={onRedo}>
            {RedoIcon}
          </button>
        </>
      )}
    </div>
  );
}

export interface ZoomProps {
  /** Current zoom (1 = 100%). */
  k: number;
  onStep: (direction: 1 | -1) => void;
  onReset: () => void;
  onFit: () => void;
}

export function ZoomControls({ k, onStep, onReset, onFit }: ZoomProps): JSX.Element {
  const percent = `${Math.round(k * 100)}%`;
  return (
    <div class={C.zoom} role="group" aria-label="ズーム">
      <button type="button" aria-label="縮小" title="縮小（-）" onClick={() => onStep(-1)}>
        {MinusIcon}
      </button>
      <button type="button" class={C.percent} aria-label={`表示倍率 ${percent}（押すと 100%）`} title="100% にする（0）" onClick={onReset}>
        {percent}
      </button>
      <button type="button" aria-label="拡大" title="拡大（+）" onClick={() => onStep(1)}>
        {PlusIcon}
      </button>
      <button type="button" aria-label="全体を表示" title="全体を表示（1）" onClick={onFit}>
        {FitIcon}
      </button>
    </div>
  );
}

export function FollowToggle({ on, onToggle }: { on: boolean; onToggle: () => void }): JSX.Element {
  return (
    <button type="button" class={C.follow} aria-pressed={on} title="AI がいま書き足している場所へ自動で移動します（L）" onClick={onToggle}>
      {LiveIcon}
      <span>ライブ追従</span>
    </button>
  );
}

export function Legend(): JSX.Element {
  return (
    <ul class={C.legend} aria-label="線の凡例">
      {LINK_TYPES.map(([type, name]) => (
        <li>
          <i class={C.swatch} data-type={type} />
          {name}
        </li>
      ))}
    </ul>
  );
}

export interface SelectionBarProps {
  ctx: Ctx;
  /** The selected items that are on the map (at least one). */
  items: BoardItem[];
  /** Bottom centre of the bar, in canvas px. */
  at: Point;
  onConnect: () => void;
  onUnpin: () => void;
  onDelete: () => void;
  /** Gives the keyboard back to the canvas (after the add form closes). */
  onRefocus: () => void;
}

/** Actions on the selection, floating above it so that selecting never changes a card's size. */
export function SelectionBar({ ctx, items, at, onConnect, onUnpin, onDelete, onRefocus }: SelectionBarProps): JSX.Element {
  const editable = !ctx.model.replaying;
  const one = items.length === 1 ? items[0] : undefined;
  const childKinds = one && CHILD_KINDS[one.kind];
  return (
    <div class={C.bar} role="group" aria-label="選択中のカード" style={pinStyle(at)}>
      {one ? (
        <>
          {one.evidence.length > 0 && <Evidence item={one} ctx={ctx} />}
          <Stamps item={one} ctx={ctx} />
          {editable && (
            <button type="button" class={C.btn} aria-label="他のカードとつなぐ" title="他のカードとつなぐ（C）" onClick={onConnect}>
              {LinkIcon}
            </button>
          )}
          {childKinds && <AddForm key={one.id} ctx={ctx} parentId={one.id} kinds={childKinds} label={`「${one.text}」に追加`} onClose={onRefocus} />}
          <CardToolbar item={one} ctx={ctx} />
        </>
      ) : (
        <>
          <span class={C.count}>{items.length} 件選択</span>
          {editable && items.some((item) => item.pos) && (
            <button type="button" class={C.btn} onClick={onUnpin}>
              自動配置に戻す
            </button>
          )}
          {editable && (
            <button type="button" class={C.btn} data-tone="danger" onClick={onDelete}>
              削除
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** Focuses the first button of a dialog when it opens, so the keyboard continues where the pointer left off. */
function useFirstButton(): { current: HTMLDivElement | null } {
  const box = useRef<HTMLDivElement>(null);
  useMount(() => (box.current as HTMLDivElement).querySelector('button')?.focus());
  return box;
}

export interface RelationPickerProps {
  /** The types that can be added between the two cards (at least one). */
  types: readonly LinkType[];
  at: Point;
  /** Opens above the point instead of below it. */
  up: boolean;
  onChoose: (type: LinkType) => void;
}

export function RelationPicker({ types, at, up, onChoose }: RelationPickerProps): JSX.Element {
  const box = useFirstButton();
  return (
    <div ref={box} class={C.pop} role="dialog" aria-label="関係の種類" data-up={up} style={pinStyle(at)}>
      <p>どういう関係ですか？</p>
      {LINK_TYPES.filter(([type]) => types.includes(type)).map(([type, name, meaning]) => (
        <button type="button" onClick={() => onChoose(type)}>
          <i class={C.swatch} data-type={type} />
          <b>{name}</b>
          <small>{meaning}</small>
        </button>
      ))}
    </div>
  );
}

const ORIGIN = { ai: 'AI が抽出した関係', human: '人が追加した関係' } as const;

export interface EdgeInfoProps {
  ctx: Ctx;
  link: BoardItem;
  at: Point;
  up: boolean;
  onRemove: () => void;
}

export function EdgeInfo({ ctx, link, at, up, onRemove }: EdgeInfoProps): JSX.Element {
  const box = useFirstButton();
  return (
    <div ref={box} class={C.pop} role="dialog" aria-label="関係" data-up={up} style={pinStyle(at)}>
      <p>
        <i class={C.swatch} data-type={link.linkType} />
        <b>{linkLabel(link.linkType)}</b>
      </p>
      <p>{linkSentence(ctx.model.view, link)}</p>
      <small>{ORIGIN[link.origin]}</small>
      {!ctx.model.replaying && (
        <button type="button" class={C.btn} onClick={onRemove}>
          {TrashIcon}この関係を外す
        </button>
      )}
    </div>
  );
}
