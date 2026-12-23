/** The inline editor's pure part: which fields a kind offers, the draft, and what changed. */
import type { BoardItem, EditableField, FieldChanges, ItemKind } from '../../../../src/core/types.js';
import { en } from '../../i18n/en.js';
import { ja } from '../../i18n/ja.js';

/**
 * Whether a note still says the words it was created with, in whichever language that was (its editor then
 * opens with them selected, so typing replaces them).
 */
export const isNotePlaceholder = (text: string): boolean => text === ja.edit.note || text === en.edit.note;

const BASIC: EditableField[] = ['text', 'detail'];
const ARGUMENT: EditableField[] = ['text', 'detail', 'speaker'];
const TASK: EditableField[] = ['text', 'detail', 'status', 'owner', 'due'];

/** Fields offered when editing a card of each kind, in form order (links have none). */
export const EDIT_FIELDS: Record<ItemKind, EditableField[]> = {
  topic: ['text', 'status', 'plannedMinutes'],
  issue: ['text', 'detail', 'status', 'optionMode', 'axis', 'chosen', 'rationale'],
  option: ['text', 'detail', 'status', 'rejectedReason', 'speaker'],
  pro: ARGUMENT,
  con: ARGUMENT,
  fact: BASIC,
  risk: BASIC,
  parking: BASIC,
  note: BASIC,
  open_question: TASK,
  action_item: TASK,
  link: [],
};

export type Draft = Partial<Record<EditableField, string>>;

/** Wire form of a field's current value (as `update` expects it): `chosen` is a comma-separated id list. */
export function fieldValue(item: BoardItem, field: EditableField): string {
  const value = item[field];
  return Array.isArray(value) ? value.join(',') : String(value);
}

export function draftOf(item: BoardItem): Draft {
  return Object.fromEntries(EDIT_FIELDS[item.kind].map((field) => [field, fieldValue(item, field)]));
}

/** The fields whose draft differs from the item (text-like values compared trimmed, as the server stores them). */
export function changedFields(item: BoardItem, draft: Draft): FieldChanges {
  const changes: FieldChanges = {};
  for (const field of EDIT_FIELDS[item.kind]) {
    const value = (draft[field] ?? fieldValue(item, field)).trim();
    if (value !== fieldValue(item, field)) changes[field] = value;
  }
  return changes;
}

/** Adds or removes one id in a comma-separated id list, keeping the order of `all`. */
export function toggleId(list: string, id: string, on: boolean, all: string[]): string {
  const current = new Set(list.split(','));
  if (on) current.add(id);
  else current.delete(id);
  return all.filter((candidate) => current.has(candidate)).join(',');
}
