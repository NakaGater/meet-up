/** Inline editor of one card: the fields of its kind, saved as a single `update` op with only what changed. */
import type { JSX } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { useMount } from '../../hooks.js';
import { MAX_DETAIL, MAX_PLANNED_MINUTES, MAX_SHORT, MAX_TEXT } from '../../../../src/core/board.js';
import type { BoardItem, EditableField } from '../../../../src/core/types.js';
import { FIELD_LABEL, KIND_LABEL, OPTION_MODE_LABEL, STATUS_LABELS } from '../../labels.js';
import { changedFields, draftOf, EDIT_FIELDS, fieldValue, isNotePlaceholder, toggleId, type Draft } from './edit.js';
import type { ItemProps } from './parts.js';
import { Button } from '../../ui/Button.js';
import { Checkbox, Input, Select, TextArea } from '../../ui/Field.js';
import { t } from '../../i18n/lang.js';

const LONG: Partial<Record<EditableField, number>> = { text: MAX_TEXT, detail: MAX_DETAIL, rationale: MAX_DETAIL, rejectedReason: MAX_TEXT };

export function EditForm({ item: live, ctx }: ItemProps): JSX.Element {
  const { model, store } = ctx;
  // What the user started from: the version they save against stays fixed while the editor is open,
  // so a change by someone else is a conflict (never a silent overwrite).
  const [item, setBase] = useState<BoardItem>(live);
  const [draft, setDraft] = useState<Draft>(() => draftOf(live));
  /** The version someone else saved first, once a save ran into it. */
  const [newer, setNewer] = useState<BoardItem | undefined>();
  const [busy, setBusy] = useState(false);
  const text = useRef<HTMLTextAreaElement>(null);
  // The editor opens on the card's words; a note that still says its placeholder has it selected, so typing replaces it.
  useMount(() => {
    (text.current as HTMLTextAreaElement).focus();
    if (item.kind === 'note' && isNotePlaceholder(item.text)) (text.current as HTMLTextAreaElement).select();
  });
  const set = (field: EditableField, value: string): void => setDraft((current) => ({ ...current, [field]: value }));
  const options = (model.node(item.id)?.children ?? []).filter((child) => child.item.kind === 'option').map((child) => child.item);

  const save = async (event: Event): Promise<void> => {
    event.preventDefault();
    const fields = changedFields(item, draft);
    if (Object.keys(fields).length === 0) return store.stopEdit();
    setBusy(true);
    const result = await store.execute({ op: 'update', id: item.id, baseVersion: item.version, fields });
    setBusy(false);
    if (result.status === 'ok') store.stopEdit();
    // On a conflict the editor stays open with the user's words, now on top of the newer version: fields the
    // user did not touch show the other person's values, and saving again overwrites the rest knowingly.
    if (result.status === 'conflict') {
      setDraft({ ...draftOf(result.current), ...fields });
      setBase(result.current);
      setNewer(result.current);
    }
  };
  /** Gives up the user's words in favour of what the other person saved. */
  const adopt = (current: BoardItem): void => {
    setDraft(draftOf(current));
    setNewer(undefined);
  };

  const control = (field: EditableField): JSX.Element => {
    const value = draft[field] as string;
    const id = `edit-${item.id}-${field}`;
    const onInput = (event: Event): void => set(field, (event.currentTarget as HTMLInputElement).value);
    if (field === 'status') {
      return (
        <Select id={id} value={value} onChange={onInput}>
          {Object.entries(STATUS_LABELS[item.kind]).map(([status, label]) => (
            <option value={status}>{label}</option>
          ))}
        </Select>
      );
    }
    if (field === 'optionMode') {
      return (
        <Select id={id} value={value} onChange={onInput}>
          <option value="">{t().edit.unset}</option>
          <option value="xor">{OPTION_MODE_LABEL.xor}</option>
          <option value="any">{OPTION_MODE_LABEL.any}</option>
        </Select>
      );
    }
    if (field === 'plannedMinutes') return <Input id={id} type="number" min="0" max={MAX_PLANNED_MINUTES} step="1" value={value} onInput={onInput} />;
    const long = LONG[field];
    if (long) return <TextArea id={id} ref={field === 'text' ? text : undefined} rows={2} maxLength={long} value={value} onInput={onInput} />;
    return <Input id={id} type="text" maxLength={MAX_SHORT} value={value} onInput={onInput} />;
  };

  return (
    <form class="editform" aria-label={t().edit.formLabel(KIND_LABEL[item.kind])} onSubmit={(event) => void save(event)} onKeyDown={(event) => event.key === 'Escape' && store.stopEdit()}>
      {EDIT_FIELDS[item.kind].map((field) =>
        field === 'chosen' ? (
          <fieldset class="ef">
            <legend>{FIELD_LABEL.chosen}</legend>
            {options.map((option) => (
              <Checkbox
                label={option.text}
                checked={(draft.chosen as string).split(',').includes(option.id)}
                onChange={(event) =>
                  set(
                    'chosen',
                    toggleId(
                      draft.chosen as string,
                      option.id,
                      event.currentTarget.checked,
                      options.map((candidate) => candidate.id),
                    ),
                  )
                }
              />
            ))}
          </fieldset>
        ) : (
          <div class="ef">
            <label for={`edit-${item.id}-${field}`}>{FIELD_LABEL[field]}</label>
            {control(field)}
          </div>
        ),
      )}
      {newer && <Conflict current={newer} draft={draft} onAdopt={() => adopt(newer)} />}
      <div class="efb">
        <Button variant="primary" type="submit" disabled={busy}>
          {t().common.save}
        </Button>
        <Button onClick={() => store.stopEdit()}>
          {t().common.cancel}
        </Button>
      </div>
    </form>
  );
}

/** After a conflict: what the other person saved in the fields the user also changed, and a way to take it. */
function Conflict({ current, draft, onAdopt }: { current: BoardItem; draft: Draft; onAdopt(): void }): JSX.Element {
  const differing = EDIT_FIELDS[current.kind].filter((field) => draft[field] !== fieldValue(current, field));
  const mine = differing.length > 0;
  return (
    <div class="ef" role="group" aria-label={t().common.otherChange}>
      <p class="hint">{mine ? t().edit.overwrite : t().edit.merged}</p>
      {differing.map((field) => (
        <p class="hint">
          {t().edit.fieldValue(FIELD_LABEL[field], fieldValue(current, field))}
        </p>
      ))}
      {mine && (
        <Button onClick={onAdopt}>
          {t().common.adoptLatest}
        </Button>
      )}
    </div>
  );
}
