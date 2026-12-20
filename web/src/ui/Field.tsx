import type { ComponentChildren, JSX } from 'preact';
import { useId } from 'preact/hooks';
import { cx } from './cx.js';

type InputAttrs = JSX.IntrinsicElements['input'];
type AreaAttrs = JSX.IntrinsicElements['textarea'];
type SelectAttrs = JSX.IntrinsicElements['select'];

/** A bare text input (styled by `.ui-input`); give it a label yourself (`aria-label` or a `<label for>`). */
export function Input({ type = 'text', class: className, ...rest }: InputAttrs): JSX.Element {
  return <input {...(rest as object)} type={type as 'text'} class={cx('ui-input', className as string | undefined)} />;
}

/** A bare multi-line input. */
export function TextArea({ class: className, ...rest }: AreaAttrs): JSX.Element {
  return <textarea {...rest} class={cx('ui-input', className as string | undefined)} />;
}

/** A bare native select. */
export function Select({ class: className, children, ...rest }: SelectAttrs): JSX.Element {
  return (
    <select {...rest} class={cx('ui-input', className as string | undefined)}>
      {children}
    </select>
  );
}

export interface FieldMeta {
  /** The visible label (with `hideLabel`, it is kept for assistive technology only). */
  label: string;
  /** Help that stays: read after the label. */
  hint?: string;
  /** What is wrong, in words: shown, announced when it appears, and tied to the control (`aria-invalid` + `aria-describedby`). */
  error?: string;
  hideLabel?: boolean;
}

/** What the control inside a field gets: its id and the accessibility attributes that tie it to the hint and the error. */
export interface FieldControl {
  id: string;
  'aria-describedby': string | undefined;
  'aria-invalid': true | undefined;
}

interface FrameProps extends FieldMeta {
  id?: string | undefined;
  class?: string;
  children(control: FieldControl): ComponentChildren;
}

/** The label, the control, the hint and the error of one form field, tied together. */
export function Field({ id, label, hint, error, hideLabel = false, class: className, children }: FrameProps): JSX.Element {
  const fallback = useId();
  const controlId = id ?? fallback;
  const hintId = `${controlId}-hint`;
  const errorId = `${controlId}-error`;
  const describedBy = [hint !== undefined && hintId, error !== undefined && errorId].filter(Boolean).join(' ');
  return (
    <div class={cx('field', className)} data-invalid={error === undefined ? undefined : true}>
      <label for={controlId} class={hideLabel ? 'sr' : undefined}>
        {label}
      </label>
      {children({ id: controlId, 'aria-describedby': describedBy === '' ? undefined : describedBy, 'aria-invalid': error === undefined ? undefined : true })}
      {hint !== undefined && (
        <p class="field-hint" id={hintId}>
          {hint}
        </p>
      )}
      {error !== undefined && (
        <p class="field-error" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export type TextFieldProps = InputAttrs & FieldMeta;

/** A labelled single-line text field. */
export function TextField({ label, hint, error, hideLabel, id, class: className, ...rest }: TextFieldProps): JSX.Element {
  return (
    <Field id={id as string | undefined} label={label} hint={hint} error={error} hideLabel={hideLabel} class={className as string | undefined}>
      {(control) => <Input {...rest} {...control} />}
    </Field>
  );
}

export type TextAreaFieldProps = AreaAttrs & FieldMeta;

/** A labelled multi-line field. */
export function TextAreaField({ label, hint, error, hideLabel, id, class: className, ...rest }: TextAreaFieldProps): JSX.Element {
  return (
    <Field id={id as string | undefined} label={label} hint={hint} error={error} hideLabel={hideLabel} class={className as string | undefined}>
      {(control) => <TextArea {...rest} {...control} />}
    </Field>
  );
}

export type SelectFieldProps = SelectAttrs & FieldMeta;

/** A labelled select. */
export function SelectField({ label, hint, error, hideLabel, id, class: className, children, ...rest }: SelectFieldProps): JSX.Element {
  return (
    <Field id={id as string | undefined} label={label} hint={hint} error={error} hideLabel={hideLabel} class={className as string | undefined}>
      {(control) => (
        <Select {...rest} {...control}>
          {children}
        </Select>
      )}
    </Field>
  );
}

export type CheckboxProps = Omit<InputAttrs, 'type' | 'role'> & { label: string };

/** A checkbox whose label is part of the click target (at least 24 x 24 CSS px). */
export function Checkbox({ label, class: className, ...rest }: CheckboxProps): JSX.Element {
  return (
    <label class={cx('check', className as string | undefined)}>
      <input {...rest} type="checkbox" />
      {label}
    </label>
  );
}
