import type { ComponentChildren, JSX } from 'preact';
import { useRef } from 'preact/hooks';

export interface TabSpec<Id extends string> {
  id: Id;
  label: string;
}

export interface TabListProps<Id extends string> {
  tabs: ReadonlyArray<TabSpec<Id>>;
  selected: Id;
  onSelect(id: Id): void;
  /** Ids are `<idPrefix>-tab-<id>` and `<idPrefix>-panel-<id>`. */
  idPrefix: string;
  /** Beside the tabs but not one of them (a close button). */
  after?: ComponentChildren;
}

export const tabId = (prefix: string, id: string): string => `${prefix}-tab-${id}`;
export const panelId = (prefix: string, id: string): string => `${prefix}-panel-${id}`;

/**
 * A row of tabs (the WAI-ARIA tabs pattern): only the selected tab is in the Tab order; Left / Right move to the
 * neighbour (wrapping) and Home / End to the ends, and the tab that gets the focus is selected.
 */
export function TabList<Id extends string>({ tabs, selected, onSelect, idPrefix, after }: TabListProps<Id>): JSX.Element {
  const list = useRef<HTMLDivElement>(null);
  const move = (event: KeyboardEvent): void => {
    const at = tabs.findIndex((tab) => tab.id === selected);
    const to = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = tabs[to] as TabSpec<Id>;
    onSelect(next.id);
    ((list.current as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]')[to] as HTMLElement).focus();
  };
  return (
    <div class="ptabs">
      <div role="tablist" ref={list} onKeyDown={move}>
        {tabs.map((tab) => (
          <button
            type="button"
            role="tab"
            key={tab.id}
            id={tabId(idPrefix, tab.id)}
            aria-selected={tab.id === selected}
            aria-controls={panelId(idPrefix, tab.id)}
            tabIndex={tab.id === selected ? 0 : -1}
            onClick={() => onSelect(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {after}
    </div>
  );
}

/** The content of the selected tab, named by the tab. */
export function TabPanel({ idPrefix, id, children, class: className }: { idPrefix: string; id: string; class?: string; children: ComponentChildren }): JSX.Element {
  return (
    <div class={className} role="tabpanel" id={panelId(idPrefix, id)} aria-labelledby={tabId(idPrefix, id)}>
      {children}
    </div>
  );
}
