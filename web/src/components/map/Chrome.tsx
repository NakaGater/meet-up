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
import { ja } from '../../i18n/ja.js';
import { localized, t } from '../../i18n/lang.js';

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

/** [tool, key, icon, needs edit rights]. */
const TOOLS: ReadonlyArray<readonly [Tool, string, JSX.Element, boolean]> = [
  ['select', 'V', CursorIcon, false],
  ['hand', 'H', HandIcon, false],
  ['note', 'N', NoteIcon, true],
  ['connect', 'C', LinkIcon, true],
];

export const TOOL_HINT: Record<Tool, string> = localized((m) => m.map.hint);
/** The connector tool's second step, in Japanese (the page's own words: `t().map.connectTarget`). */
export const CONNECT_TARGET_HINT = ja.map.connectTarget;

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
    <div class={C.tools} role="toolbar" aria-label={t().map.tools} aria-orientation="vertical">
      {TOOLS.filter(([, , , edits]) => editable || !edits).map(([id, key, icon]) => (
        <button type="button" aria-label={t().map.tool[id]} data-tool={id} aria-pressed={tool === id} title={t().map.toolTitle(t().map.tool[id], key)} onClick={() => onTool(id)}>
          {icon}
        </button>
      ))}
      {editable && (
        <>
          <i class={C.sep} />
          <button type="button" aria-label={t().common.undo} title={t().map.undoTitle} disabled={!canUndo} onClick={onUndo}>
            {UndoIcon}
          </button>
          <button type="button" aria-label={t().common.redo} title={t().map.redoTitle} disabled={!canRedo} onClick={onRedo}>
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
    <div class={C.zoom} role="group" aria-label={t().map.zoom}>
      <button type="button" aria-label={t().map.zoomOut} title={t().map.zoomOutTitle} onClick={() => onStep(-1)}>
        {MinusIcon}
      </button>
      <button type="button" class={C.percent} aria-label={t().map.zoomLabel(percent)} title={t().map.zoomResetTitle} onClick={onReset}>
        {percent}
      </button>
      <button type="button" aria-label={t().map.zoomIn} title={t().map.zoomInTitle} onClick={() => onStep(1)}>
        {PlusIcon}
      </button>
      <button type="button" aria-label={t().map.fit} title={t().map.fitTitle} onClick={onFit}>
        {FitIcon}
      </button>
    </div>
  );
}

export function FollowToggle({ on, onToggle }: { on: boolean; onToggle: () => void }): JSX.Element {
  return (
    <button type="button" class={C.follow} aria-pressed={on} title={t().map.followTitle} onClick={onToggle}>
      {LiveIcon}
      <span>{t().map.follow}</span>
    </button>
  );
}

export function Legend(): JSX.Element {
  return (
    <ul class={C.legend} aria-label={t().map.legend}>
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
    <div class={C.bar} role="group" aria-label={t().map.selection} style={pinStyle(at)}>
      {one ? (
        <>
          {one.evidence.length > 0 && <Evidence item={one} ctx={ctx} />}
          <Stamps item={one} ctx={ctx} />
          {editable && (
            <button type="button" class={C.btn} aria-label={t().map.connect} title={t().map.connectTitle} onClick={onConnect}>
              {LinkIcon}
            </button>
          )}
          {childKinds && <AddForm key={one.id} ctx={ctx} parentId={one.id} kinds={childKinds} label={t().edit.addTo(one.text)} onClose={onRefocus} />}
          <CardToolbar item={one} ctx={ctx} />
        </>
      ) : (
        <>
          <span class={C.count}>{t().map.selected(items.length)}</span>
          {editable && items.some((item) => item.pos) && (
            <button type="button" class={C.btn} onClick={onUnpin}>
              {t().common.autoPlace}
            </button>
          )}
          {editable && (
            <button type="button" class={C.btn} data-tone="danger" onClick={onDelete}>
              {t().common.delete}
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
    <div ref={box} class={C.pop} role="dialog" aria-label={t().map.picker} data-up={up} style={pinStyle(at)}>
      <p>{t().map.pickerQuestion}</p>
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
    <div ref={box} class={C.pop} role="dialog" aria-label={t().map.relation} data-up={up} style={pinStyle(at)}>
      <p>
        <i class={C.swatch} data-type={link.linkType} />
        <b>{linkLabel(link.linkType)}</b>
      </p>
      <p>{linkSentence(ctx.model.view, link)}</p>
      <small>{t().map.origin[link.origin]}</small>
      {!ctx.model.replaying && (
        <button type="button" class={C.btn} onClick={onRemove}>
          {TrashIcon}{t().map.removeRelation}
        </button>
      )}
    </div>
  );
}
