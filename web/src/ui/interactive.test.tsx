// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmGroup } from './ConfirmGroup.js';
import { Dialog } from './Dialog.js';
import { Checkbox, Field, Input, Select, SelectField, TextArea, TextAreaField, TextField } from './Field.js';
import { XIcon } from './icons.js';
import { MenuButton, MenuItem, MenuSeparator } from './Menu.js';
import { panelId, TabList, TabPanel, tabId } from './Tabs.js';
import { mount, render, user } from './ui.test.kit.js';

describe('Input, TextArea, Select', () => {
  it('are text inputs of the design system', () => {
    const i = mount(<Input aria-label="名前" class="wide" />);
    expect(i.className).toBe('ui-input wide');
    expect(i.getAttribute('type')).toBe('text');
    expect(mount(<Input type="password" aria-label="x" />).getAttribute('type')).toBe('password');
    expect(mount(<Input aria-label="x" />).className).toBe('ui-input');
    expect(mount(<TextArea aria-label="x" class="k" />).className).toBe('ui-input k');
    expect(mount(<TextArea aria-label="x" />).className).toBe('ui-input');
    const s = mount(<Select aria-label="x" class="k"><option>a</option></Select>);
    expect(s.className).toBe('ui-input k');
    expect(s.querySelectorAll('option').length).toBe(1);
    expect(mount(<Select aria-label="x" />).className).toBe('ui-input');
  });
});

describe('Field', () => {
  it('ties the label to the control by id', () => {
    const f = mount(<Field label="メール" id="m">{(c) => <Input {...c} />}</Field>);
    expect(f.className).toBe('field');
    const label = f.querySelector('label') as HTMLLabelElement;
    expect(label.getAttribute('for')).toBe('m');
    expect(label.hasAttribute('class')).toBe(false);
    expect(f.querySelector('input')?.id).toBe('m');
    expect(f.hasAttribute('data-invalid')).toBe(false);
    expect(f.querySelector('input')?.hasAttribute('aria-describedby')).toBe(false);
    expect(f.querySelector('input')?.hasAttribute('aria-invalid')).toBe(false);
    expect(f.querySelector('.field-hint')).toBeNull();
    expect(f.querySelector('.field-error')).toBeNull();
  });
  it('makes an id when none is given', () => {
    const f = mount(<Field label="x">{(c) => <Input {...c} />}</Field>);
    const id = f.querySelector('input')?.id as string;
    expect(id).not.toBe('');
    expect(f.querySelector('label')?.getAttribute('for')).toBe(id);
  });
  it('reads the hint after the label', () => {
    const f = mount(<Field label="x" id="m" hint="半角で">{(c) => <Input {...c} />}</Field>);
    const hint = f.querySelector('.field-hint') as HTMLElement;
    expect(hint.id).toBe('m-hint');
    expect(hint.textContent).toBe('半角で');
    expect(f.querySelector('input')?.getAttribute('aria-describedby')).toBe('m-hint');
    expect(f.querySelector('input')?.hasAttribute('aria-invalid')).toBe(false);
  });
  it('announces an error, marks the control invalid and ties both to it', () => {
    const f = mount(<Field label="x" id="m" hint="半角で" error="必須です">{(c) => <Input {...c} />}</Field>);
    const error = f.querySelector('.field-error') as HTMLElement;
    expect(error.id).toBe('m-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toBe('必須です');
    const input = f.querySelector('input') as HTMLInputElement;
    expect(input.getAttribute('aria-describedby')).toBe('m-hint m-error');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(f.getAttribute('data-invalid')).toBe('true');
  });
  it('error alone is the only description; an empty string still counts as an error', () => {
    const f = mount(<Field label="x" id="m" error="">{(c) => <Input {...c} />}</Field>);
    expect(f.querySelector('input')?.getAttribute('aria-describedby')).toBe('m-error');
    const h = mount(<Field label="x" id="n" hint="">{(c) => <Input {...c} />}</Field>);
    expect(h.querySelector('input')?.getAttribute('aria-describedby')).toBe('n-hint');
  });
  it('can hide the label visually only, and takes a class', () => {
    const f = mount(<Field label="x" id="m" hideLabel class="k">{(c) => <Input {...c} />}</Field>);
    expect(f.className).toBe('field k');
    expect(f.querySelector('label')?.className).toBe('sr');
    expect(f.querySelector('label')?.textContent).toBe('x');
  });
});

describe('TextField, TextAreaField, SelectField', () => {
  it('a text field is found by its label and passes attributes to the input', () => {
    render(<TextField label="表示名" id="n" value="花子" maxLength={20} error="長すぎます" hint="ヒント" class="k" />);
    const input = screen.getByLabelText('表示名') as HTMLInputElement;
    expect(input.value).toBe('花子');
    expect(input.maxLength).toBe(20);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.className).toBe('ui-input');
    expect(input.closest('.field')?.className).toBe('field k');
    expect(screen.getByText('長すぎます')).toBeTruthy();
  });
  it('a text field without error or hint has neither description nor invalid mark', () => {
    render(<TextField label="表示名" hideLabel />);
    const input = screen.getByLabelText('表示名');
    expect(input.hasAttribute('aria-describedby')).toBe(false);
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    expect(input.closest('.field')?.querySelector('label')?.className).toBe('sr');
  });
  it('a text area field', () => {
    render(<TextAreaField label="メモ" id="t" rows={4} error="空です" hint="h" class="k" hideLabel />);
    const area = screen.getByLabelText('メモ') as HTMLTextAreaElement;
    expect(area.tagName).toBe('TEXTAREA');
    expect(area.rows).toBe(4);
    expect(area.getAttribute('aria-describedby')).toBe('t-hint t-error');
    expect(area.closest('.field')?.className).toBe('field k');
    expect(area.closest('.field')?.querySelector('label')?.className).toBe('sr');
  });
  it('a select field', () => {
    render(
      <SelectField label="種類" id="s" error="選んでください" hint="h" class="k" hideLabel>
        <option value="a">A</option>
        <option value="b">B</option>
      </SelectField>,
    );
    const select = screen.getByLabelText('種類') as HTMLSelectElement;
    expect(select.options.length).toBe(2);
    expect(select.getAttribute('aria-invalid')).toBe('true');
    expect(select.getAttribute('aria-describedby')).toBe('s-hint s-error');
    expect(select.closest('.field')?.className).toBe('field k');
    expect(select.closest('.field')?.querySelector('label')?.className).toBe('sr');
  });
  it('a select field without error', () => {
    render(<SelectField label="種類"><option>A</option></SelectField>);
    const select = screen.getByLabelText('種類');
    expect(select.hasAttribute('aria-invalid')).toBe(false);
    expect(select.hasAttribute('aria-describedby')).toBe(false);
  });
});

describe('Checkbox', () => {
  it('the label is part of the click target', async () => {
    const onChange = vi.fn();
    render(<Checkbox label="完了" class="k" onChange={onChange} />);
    const box = screen.getByLabelText('完了') as HTMLInputElement;
    expect(box.type).toBe('checkbox');
    expect(box.closest('label')?.className).toBe('check k');
    await user().click(screen.getByText('完了'));
    expect(box.checked).toBe(true);
    expect(onChange).toHaveBeenCalledOnce();
  });
  it('has just the check class by default', () => {
    expect(mount(<Checkbox label="x" />).className).toBe('check');
  });
});

describe('Dialog', () => {
  it('is a labelled modal dialog that takes the focus, with a named close button', () => {
    const onClose = vi.fn();
    render(<Dialog title="名前の変更" onClose={onClose}><p>中身</p></Dialog>);
    const dialog = screen.getByRole('dialog', { name: '名前の変更' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.className).toBe('dialog');
    expect(document.activeElement).toBe(dialog);
    expect(screen.getByRole('heading', { name: /名前の変更/ })).toBeTruthy();
    expect(screen.getByText('中身')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
  it('closes with Escape and only with Escape', async () => {
    const onClose = vi.fn();
    render(<Dialog title="t" onClose={onClose}><button type="button">a</button></Dialog>);
    await user().keyboard('a');
    expect(onClose).not.toHaveBeenCalled();
    await user().keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });
  it('closes on a click on the backdrop, not on the dialog itself', () => {
    const onClose = vi.fn();
    render(<Dialog title="t" onClose={onClose}><p>x</p></Dialog>);
    fireEvent.mouseDown(screen.getByRole('dialog'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.querySelector('.scrim') as Element);
    expect(onClose).toHaveBeenCalledOnce();
  });
  it('keeps Tab and Shift+Tab inside', async () => {
    render(<Dialog title="t" onClose={() => undefined}><button type="button">一つ目</button><button type="button">二つ目</button></Dialog>);
    const dialog = screen.getByRole('dialog');
    const u = user();
    const [x, first, second] = [screen.getByRole('button', { name: '閉じる' }), screen.getByText('一つ目'), screen.getByText('二つ目')];
    expect(document.activeElement).toBe(dialog);
    await u.tab();
    expect(document.activeElement).toBe(x);
    await u.tab();
    await u.tab();
    expect(document.activeElement).toBe(second);
    await u.tab();
    expect(document.activeElement).toBe(x);
    await u.tab({ shift: true });
    expect(document.activeElement).toBe(second);
    first.focus();
    await u.tab({ shift: true });
    expect(document.activeElement).toBe(x);
    await u.tab({ shift: true });
    expect(document.activeElement).toBe(second);
  });
  it('hands the focus back to where it was', async () => {
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>開く</button>
          {open && <Dialog title="t" onClose={() => setOpen(false)}>x</Dialog>}
        </>
      );
    }
    render(<Host />);
    const opener = screen.getByText('開く');
    opener.focus();
    await user().click(opener);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    await user().keyboard('{Escape}');
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});

describe('ConfirmGroup', () => {
  const setup = (props: Partial<Parameters<typeof ConfirmGroup>[0]> = {}) => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmGroup label="削除の確認" confirmLabel="削除する" onConfirm={onConfirm} onCancel={onCancel} {...props}>
        <p>本当に？</p>
      </ConfirmGroup>,
    );
    return { onConfirm, onCancel, group: screen.getByRole('group', { name: '削除の確認' }) };
  };
  it('asks, and either confirms or backs out', async () => {
    const { onConfirm, onCancel, group } = setup();
    expect(group.className).toBe('ui-confirm');
    expect(group.hasAttribute('data-framed')).toBe(false);
    expect(screen.getByText('本当に？')).toBeTruthy();
    const confirm = screen.getByRole('button', { name: '削除する' });
    expect(confirm.getAttribute('data-tone')).toBe('danger-solid');
    await user().click(confirm);
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
    await user().click(screen.getByRole('button', { name: 'やめる' }));
    expect(onCancel).toHaveBeenCalledOnce();
  });
  it('can be framed, with other words and a milder look', () => {
    const { group } = setup({ framed: true, cancelLabel: 'キャンセル', confirmVariant: 'primary' });
    expect(group.getAttribute('data-framed')).toBe('true');
    expect(screen.getByRole('button', { name: 'キャンセル' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '削除する' }).getAttribute('data-tone')).toBe('primary');
  });
  it('while busy neither button can be pressed', () => {
    setup({ busy: true });
    expect((screen.getByRole('button', { name: '削除する' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'やめる' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('disabled holds back only the confirming button', () => {
    setup({ disabled: true });
    expect((screen.getByRole('button', { name: '削除する' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'やめる' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('is enabled otherwise', () => {
    setup();
    expect((screen.getByRole('button', { name: '削除する' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'やめる' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('MenuButton', () => {
  function Host({ onPick = () => undefined }: { onPick?: () => void }) {
    const [open, setOpen] = useState(false);
    return (
      <div>
        <MenuButton label="その他" icon={XIcon} open={open} onOpenChange={setOpen}>
          {(close) => (
            <>
              <MenuItem onClick={() => { onPick(); close(); }}>一つ目</MenuItem>
              <MenuSeparator />
              <MenuItem>二つ目</MenuItem>
              <MenuItem>三つ目</MenuItem>
            </>
          )}
        </MenuButton>
        <button type="button">外</button>
      </div>
    );
  }
  const toggle = () => screen.getByRole('button', { name: 'その他' });

  it('is closed at first and says it has a menu', () => {
    render(<Host />);
    expect(toggle().getAttribute('aria-haspopup')).toBe('menu');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(toggle().getAttribute('title')).toBe('その他');
    expect(toggle().getAttribute('data-icon')).toBe('true');
    expect(screen.queryByRole('menu')).toBeNull();
  });
  it('opens with the focus on the first entry and is named like the button', async () => {
    render(<Host />);
    await user().click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    const menu = screen.getByRole('menu', { name: 'その他' });
    expect(menu.querySelectorAll('[role="menuitem"]').length).toBe(3);
    expect(menu.querySelector('hr')).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '一つ目' }));
    expect(screen.getByRole('menuitem', { name: '一つ目' }).getAttribute('type')).toBe('button');
  });
  it('can name the open menu differently', async () => {
    render(
      <MenuButton label="その他" menuLabel="操作" icon={XIcon} open onOpenChange={() => undefined}>
        {() => <MenuItem>x</MenuItem>}
      </MenuButton>,
    );
    expect(screen.getByRole('menu', { name: '操作' })).toBeTruthy();
  });
  it('moves with the arrow keys and wraps; other keys do nothing', async () => {
    render(<Host />);
    const u = user();
    await u.click(toggle());
    await u.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '二つ目' }));
    await u.keyboard('{ArrowDown}{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '一つ目' }));
    await u.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '三つ目' }));
    await u.keyboard('x');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '三つ目' }));
    expect(screen.queryByRole('menu')).not.toBeNull();
  });
  it('Escape closes it and returns the focus to the button', async () => {
    render(<Host />);
    await user().click(toggle());
    await user().keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });
  it('picking an entry runs it, closes the menu and returns the focus', async () => {
    const onPick = vi.fn();
    render(<Host onPick={onPick} />);
    await user().click(toggle());
    await user().click(screen.getByRole('menuitem', { name: '一つ目' }));
    expect(onPick).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });
  it('the button toggles it', async () => {
    render(<Host />);
    await user().click(toggle());
    await user().click(toggle());
    expect(screen.queryByRole('menu')).toBeNull();
  });
  it('a click elsewhere closes it, a click inside does not', async () => {
    render(<Host />);
    await user().click(toggle());
    fireEvent.mouseDown(screen.getByRole('menu'));
    expect(screen.queryByRole('menu')).not.toBeNull();
    fireEvent.mouseDown(screen.getByText('外'));
    expect(screen.queryByRole('menu')).toBeNull();
  });
  it('the focus leaving for another control closes it; moving inside does not; losing it to nothing does not', async () => {
    render(<Host />);
    const u = user();
    await u.click(toggle());
    await u.keyboard('{ArrowDown}');
    expect(screen.queryByRole('menu')).not.toBeNull();
    screen.getByText('外').focus();
    await act(async () => undefined);
    expect(screen.queryByRole('menu')).toBeNull();
    await u.click(toggle());
    (document.activeElement as HTMLElement).blur();
    await act(async () => undefined);
    expect(screen.queryByRole('menu')).not.toBeNull();
  });
  it('stops listening to clicks when it goes away', () => {
    const remove = vi.spyOn(document, 'removeEventListener');
    const { unmount } = render(<Host />);
    unmount();
    expect(remove).toHaveBeenCalledWith('mousedown', expect.any(Function));
  });
});

describe('TabList and TabPanel', () => {
  const tabs = [
    { id: 'a', label: 'ひとつ' },
    { id: 'b', label: 'ふたつ' },
    { id: 'c', label: 'みっつ' },
  ] as const;
  function Host({ start = 'a' as 'a' | 'b' | 'c' }) {
    const [selected, setSelected] = useState<'a' | 'b' | 'c'>(start);
    return (
      <>
        <TabList tabs={tabs} selected={selected} onSelect={(id) => setSelected(id)} idPrefix="p" after={<button type="button">閉じる</button>} />
        <TabPanel idPrefix="p" id={selected} class="pane">中身 {selected}</TabPanel>
      </>
    );
  }
  it('names ids from the prefix', () => {
    expect(tabId('p', 'a')).toBe('p-tab-a');
    expect(panelId('p', 'a')).toBe('p-panel-a');
  });
  it('has a tablist of tabs, only the selected one in the Tab order, each controlling its panel', () => {
    render(<Host />);
    const list = screen.getByRole('tablist');
    expect(list.parentElement?.className).toBe('ptabs');
    const found = screen.getAllByRole('tab');
    expect(found.map((t) => t.textContent)).toEqual(['ひとつ', 'ふたつ', 'みっつ']);
    expect(found.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(found.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    expect(found.map((t) => t.getAttribute('type'))).toEqual(['button', 'button', 'button']);
    expect(found[1]?.id).toBe('p-tab-b');
    expect(found[1]?.getAttribute('aria-controls')).toBe('p-panel-b');
    const panel = screen.getByRole('tabpanel');
    expect(panel.id).toBe('p-panel-a');
    expect(panel.getAttribute('aria-labelledby')).toBe('p-tab-a');
    expect(panel.className).toBe('pane');
    expect(list.contains(screen.getByText('閉じる'))).toBe(false);
  });
  it('a click selects', async () => {
    render(<Host />);
    await user().click(screen.getByRole('tab', { name: 'ふたつ' }));
    expect(screen.getByRole('tab', { name: 'ふたつ' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('中身 b')).toBeTruthy();
  });
  it.each([
    ['a', '{ArrowRight}', 'ふたつ'],
    ['c', '{ArrowRight}', 'ひとつ'],
    ['b', '{ArrowLeft}', 'ひとつ'],
    ['a', '{ArrowLeft}', 'みっつ'],
    ['b', '{Home}', 'ひとつ'],
    ['b', '{End}', 'みっつ'],
  ] as const)('from %s, %s selects and focuses %s', async (start, key, name) => {
    render(<Host start={start} />);
    screen.getByRole('tab', { selected: true }).focus();
    await user().keyboard(key);
    const now = screen.getByRole('tab', { name });
    expect(now.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(now);
  });
  it('other keys do nothing', async () => {
    render(<Host start="b" />);
    screen.getByRole('tab', { selected: true }).focus();
    await user().keyboard('x{ArrowDown}');
    expect(screen.getByRole('tab', { name: 'ふたつ' }).getAttribute('aria-selected')).toBe('true');
  });
  it('an arrow does not scroll the page', () => {
    render(<Host />);
    expect(fireEvent.keyDown(screen.getByRole('tab', { selected: true }), { key: 'ArrowRight' })).toBe(false);
    expect(fireEvent.keyDown(screen.getByRole('tab', { selected: true }), { key: 'x' })).toBe(true);
  });
});
