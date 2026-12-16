// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { describe, expect, it, vi } from 'vitest';
import '../../harness.test.kit.js';
import { MAX_NAME } from '../../prefs.js';
import { Dialog } from './Dialog.js';
import { NameForm } from './NameForm.js';

function Host(): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>開く</button>
      {open && (
        <Dialog title="設定" onClose={() => setOpen(false)}>
          <button>一つ目</button>
          <button>二つ目</button>
        </Dialog>
      )}
    </>
  );
}
const open = async () => {
  const user = userEvent.setup();
  render(<Host />);
  await user.click(screen.getByRole('button', { name: '開く' }));
  return { user, dialog: screen.getByRole('dialog', { name: '設定' }) };
};
const closed = (): boolean => screen.queryByRole('dialog') === null;

describe('Dialog', () => {
  it('is a modal dialog that takes the focus when it opens', async () => {
    const { dialog } = await open();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(dialog);
    expect(dialog.tabIndex).toBe(-1);
    expect(screen.getByRole('heading', { name: '設定' })).toBeTruthy();
  });
  it('closes with Esc and hands the focus back to where it was', async () => {
    const { user } = await open();
    await user.keyboard('{Escape}');
    expect(closed()).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '開く' }));
  });
  it('stays open on other keys', async () => {
    const { user } = await open();
    const { dialog } = { dialog: screen.getByRole('dialog') };
    await user.keyboard('a{Enter}');
    expect(closed()).toBe(false);
    expect(document.activeElement).toBe(dialog);
  });
  it('closes with the × button', async () => {
    const { user } = await open();
    await user.click(screen.getByRole('button', { name: '閉じる' }));
    expect(closed()).toBe(true);
  });
  it('closes when the backdrop is pressed, not when the dialog itself is', async () => {
    const { dialog } = await open();
    fireEvent.mouseDown(dialog);
    fireEvent.mouseDown(screen.getByRole('button', { name: '一つ目' }));
    expect(closed()).toBe(false);
    // whatever surrounds the dialog on the screen: a press on any of it is a press outside the dialog
    for (let outside = dialog.parentElement; outside && outside !== document.body; outside = outside.parentElement) fireEvent.mouseDown(outside);
    expect(closed()).toBe(true);
  });
  it('keeps Tab inside', async () => {
    const { user } = await open();
    screen.getByRole('button', { name: '二つ目' }).focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '閉じる' }));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '二つ目' }));
  });
});

describe('NameForm', () => {
  const show = (initial = '') => {
    const onSubmit = vi.fn();
    render(<NameForm title="表示名の入力" initial={initial} submitLabel="参加する" onSubmit={onSubmit} />);
    return { onSubmit, user: userEvent.setup(), input: screen.getByLabelText('表示名') as HTMLInputElement, button: screen.getByRole('button', { name: '参加する' }) as HTMLButtonElement };
  };
  it('submits the cleaned name', async () => {
    const { onSubmit, user, input, button } = show();
    expect(screen.getByRole('form', { name: '表示名の入力' })).toBeTruthy();
    await user.type(input, '  山田   太郎 ');
    await user.click(button);
    expect(onSubmit.mock.calls).toEqual([['山田 太郎']]);
    expect(fireEvent.submit(screen.getByRole('form', { name: '表示名の入力' }))).toBe(false);
  });
  it('submits with Enter', async () => {
    const { onSubmit, user, input } = show();
    await user.type(input, '山田{Enter}');
    expect(onSubmit.mock.calls).toEqual([['山田']]);
  });
  it('cannot be sent while the name is blank', async () => {
    const { user, input, button } = show();
    expect(button.disabled).toBe(true);
    await user.type(input, '   ');
    expect(button.disabled).toBe(true);
    await user.type(input, 'a');
    expect(button.disabled).toBe(false);
  });
  it('starts from the current name and bounds the length', () => {
    const { input, button } = show('田中');
    expect(input.value).toBe('田中');
    expect(button.disabled).toBe(false);
    expect(input.maxLength).toBe(MAX_NAME);
  });
});
