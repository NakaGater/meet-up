// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { Badge } from './Badge.js';
import { Banner, Notice } from './Banner.js';
import { PRODUCT_NAME, BOARD_NAME } from './brand.js';
import { Button, ButtonLink } from './Button.js';
import { Card } from './Card.js';
import { cx } from './cx.js';
import { IconButton, ToolbarButton } from './IconButton.js';
import { XIcon } from './icons.js';
import { Link } from './Link.js';
import { Spinner } from './Spinner.js';
import { Stack } from './Stack.js';
import { Wordmark } from './Wordmark.js';
import { mount, render } from './ui.test.kit.js';

describe('cx', () => {
  it('joins the class names that are there', () => {
    expect(cx('a', false, null, undefined, '', 'b')).toBe('a b');
  });
  it('is undefined when nothing is left, so no empty class attribute is drawn', () => {
    expect(cx(false, undefined, '')).toBeUndefined();
    expect(mount(<div class={cx(undefined)} />).hasAttribute('class')).toBe(false);
  });
});

describe('brand', () => {
  it('has a product name and a board name', () => {
    expect(PRODUCT_NAME).not.toBe('');
    expect(BOARD_NAME).not.toBe('');
  });
});

describe('Button', () => {
  it('is a plain button of type button by default', () => {
    const b = mount(<Button>保存</Button>);
    expect(b.tagName).toBe('BUTTON');
    expect(b.getAttribute('type')).toBe('button');
    expect(b.className).toBe('btn');
    expect(b.hasAttribute('data-tone')).toBe(false);
    expect(b.hasAttribute('data-size')).toBe(false);
    expect(b.hasAttribute('aria-busy')).toBe(false);
    expect((b as HTMLButtonElement).disabled).toBe(false);
    expect(b.textContent).toBe('保存');
  });
  it.each([
    ['primary', 'primary'],
    ['accent', 'yes'],
    ['danger', 'danger'],
    ['danger-solid', 'danger-solid'],
    ['ghost', 'ghost'],
  ] as const)('variant %s reads as data-tone=%s', (variant, tone) => {
    expect(mount(<Button variant={variant}>x</Button>).getAttribute('data-tone')).toBe(tone);
  });
  it('has no tone for the secondary variant', () => {
    expect(mount(<Button variant="secondary">x</Button>).hasAttribute('data-tone')).toBe(false);
  });
  it('states a size other than the default', () => {
    expect(mount(<Button size="sm">x</Button>).getAttribute('data-size')).toBe('sm');
    expect(mount(<Button size="lg">x</Button>).getAttribute('data-size')).toBe('lg');
    expect(mount(<Button size="md">x</Button>).hasAttribute('data-size')).toBe(false);
  });
  it('is a submit button when asked and adds the caller classes', () => {
    const b = mount(<Button type="submit" class="wide">x</Button>);
    expect(b.getAttribute('type')).toBe('submit');
    expect(b.className).toBe('btn wide');
  });
  it('passes other attributes on', () => {
    expect(mount(<Button title="ヒント" id="b1">x</Button>).getAttribute('title')).toBe('ヒント');
  });
  it('while loading is busy, disabled, and shows a decorative spinner before the words', () => {
    const b = mount(<Button loading>送信</Button>) as HTMLButtonElement;
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect(b.disabled).toBe(true);
    const spinner = b.querySelector('.ui-spinner') as HTMLElement;
    expect(spinner.getAttribute('aria-hidden')).toBe('true');
    expect(b.firstElementChild).toBe(spinner);
    expect(b.textContent).toBe('送信');
  });
  it('is disabled when told to, without being busy', () => {
    const b = mount(<Button disabled>x</Button>) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(b.hasAttribute('aria-busy')).toBe(false);
    expect(b.querySelector('.ui-spinner')).toBeNull();
  });
});

describe('ButtonLink', () => {
  it('is a link that looks like a button', () => {
    const a = mount(<ButtonLink variant="primary" size="lg" class="x" {...{ href: '#go' }}>行く</ButtonLink>);
    expect(a.tagName).toBe('A');
    expect(a.getAttribute('href')).toBe('#go');
    expect(a.className).toBe('btn x');
    expect(a.getAttribute('data-tone')).toBe('primary');
    expect(a.getAttribute('data-size')).toBe('lg');
  });
  it('has the plain look by default', () => {
    const a = mount(<ButtonLink {...{ href: '#go' }}>行く</ButtonLink>);
    expect(a.className).toBe('btn');
    expect(a.hasAttribute('data-tone')).toBe(false);
    expect(a.hasAttribute('data-size')).toBe(false);
  });
});

describe('IconButton', () => {
  it('names itself from the label and is a button of type button', () => {
    const b = mount(<IconButton label="閉じる">{XIcon}</IconButton>);
    expect(b.getAttribute('aria-label')).toBe('閉じる');
    expect(b.getAttribute('type')).toBe('button');
    expect(b.className).toBe('xbtn');
    expect(b.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });
  it('keeps the caller class and attributes', () => {
    const b = mount(<IconButton label="x" class="more" type="submit" title="t">{XIcon}</IconButton>);
    expect(b.className).toBe('xbtn more');
    expect(b.getAttribute('type')).toBe('submit');
    expect(b.getAttribute('title')).toBe('t');
  });
});

describe('ToolbarButton', () => {
  it('names itself from the label; an icon with a word is not the square form', () => {
    const b = mount(<ToolbarButton label="共有">{XIcon}共有</ToolbarButton>);
    expect(b.className).toBe('tbtn');
    expect(b.getAttribute('aria-label')).toBe('共有');
    expect(b.getAttribute('type')).toBe('button');
    expect(b.hasAttribute('data-icon')).toBe(false);
  });
  it('is the square form with iconOnly and can be a toggle', () => {
    const b = mount(<ToolbarButton label="x" iconOnly class="k" aria-pressed={true}>{XIcon}</ToolbarButton>);
    expect(b.getAttribute('data-icon')).toBe('true');
    expect(b.className).toBe('tbtn k');
    expect(b.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('Badge', () => {
  it.each([
    ['neutral', 'lock'],
    ['success', 'ok'],
    ['warning', 'low'],
    ['danger', 'unanswered'],
  ] as const)('tone %s is data-tone=%s', (tone, data) => {
    const b = mount(<Badge tone={tone} title="説明">確認済み</Badge>);
    expect(b.className).toBe('bd');
    expect(b.getAttribute('data-tone')).toBe(data);
    expect(b.getAttribute('title')).toBe('説明');
    expect(b.textContent).toBe('確認済み');
  });
  it('has no title unless given', () => {
    expect(mount(<Badge tone="neutral">x</Badge>).hasAttribute('title')).toBe(false);
  });
});

describe('Banner and Notice', () => {
  it.each([
    ['info', 'quiet'],
    ['danger', 'danger'],
    ['inverse', 'replay'],
  ] as const)('banner tone %s', (tone, data) => {
    const b = mount(<Banner tone={tone}>x</Banner>);
    expect(b.className).toBe('banner');
    expect(b.getAttribute('data-tone')).toBe(data);
  });
  it('the warning banner is the default look; it is announced politely unless told otherwise', () => {
    const b = mount(<Banner tone="warning">x</Banner>);
    expect(b.hasAttribute('data-tone')).toBe(false);
    expect(b.getAttribute('role')).toBe('status');
    expect(mount(<Banner tone="danger" role="alert">x</Banner>).getAttribute('role')).toBe('alert');
  });
  it('the notice carries its tone and, only when asked, a role', () => {
    const n = mount(<Notice tone="success" role="alert">できました</Notice>);
    expect(n.tagName).toBe('P');
    expect(n.className).toBe('ui-notice');
    expect(n.getAttribute('data-tone')).toBe('success');
    expect(n.getAttribute('role')).toBe('alert');
    expect(mount(<Notice tone="info">x</Notice>).hasAttribute('role')).toBe(false);
  });
});

describe('Card', () => {
  it('is a div by default and a chosen element otherwise', () => {
    expect(mount(<Card>x</Card>).tagName).toBe('DIV');
    expect(mount(<Card>x</Card>).className).toBe('ui-card');
    const s = mount(<Card as="section" class="more" aria-label="設定">x</Card>);
    expect(s.tagName).toBe('SECTION');
    expect(s.className).toBe('ui-card more');
    expect(s.getAttribute('aria-label')).toBe('設定');
  });
});

describe('Link', () => {
  it('is a text link', () => {
    const a = mount(<Link class="x" {...{ href: '#a' }}>見る</Link>);
    expect(a.className).toBe('ui-link x');
    expect(a.getAttribute('href')).toBe('#a');
    expect(a.hasAttribute('target')).toBe(false);
    expect(a.hasAttribute('rel')).toBe(false);
  });
  it('opens an external one in a new tab without opener or referrer', () => {
    const a = mount(<Link external {...{ href: '#a' }}>見る</Link>);
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
  });
});

describe('Stack', () => {
  it('is a column with a gap of 8', () => {
    const s = mount(<Stack>x</Stack>);
    expect(s.tagName).toBe('DIV');
    expect(s.className).toBe('ui-stack');
    expect(s.getAttribute('data-direction')).toBe('column');
    expect(s.getAttribute('data-gap')).toBe('8');
    expect(s.hasAttribute('data-wrap')).toBe(false);
    expect(s.hasAttribute('data-align')).toBe(false);
  });
  it('takes direction, gap, wrap, alignment and element', () => {
    const s = mount(<Stack as="ul" direction="row" gap={16} wrap align="center" class="k" aria-label="一覧">x</Stack>);
    expect(s.tagName).toBe('UL');
    expect(s.className).toBe('ui-stack k');
    expect(s.getAttribute('data-direction')).toBe('row');
    expect(s.getAttribute('data-gap')).toBe('16');
    expect(s.getAttribute('data-wrap')).toBe('true');
    expect(s.getAttribute('data-align')).toBe('center');
    expect(s.getAttribute('aria-label')).toBe('一覧');
  });
});

describe('Spinner', () => {
  it('on its own is announced, with a default label', () => {
    const s = mount(<Spinner />);
    expect(s.className).toBe('ui-spinner');
    expect(s.getAttribute('role')).toBe('status');
    expect(s.getAttribute('aria-label')).toBe('読み込み中');
    expect(s.hasAttribute('aria-hidden')).toBe(false);
  });
  it('takes another label', () => {
    expect(mount(<Spinner label="保存中" />).getAttribute('aria-label')).toBe('保存中');
  });
  it('inside a control is decorative and silent', () => {
    const s = mount(<Spinner decorative label="x" />);
    expect(s.getAttribute('aria-hidden')).toBe('true');
    expect(s.hasAttribute('role')).toBe(false);
    expect(s.hasAttribute('aria-label')).toBe(false);
  });
});

describe('Wordmark', () => {
  it('shows the mark and the product name', () => {
    const w = mount(<Wordmark />);
    expect(w.className).toBe('wordmark');
    expect(w.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(w.querySelector('.wordmark-name')?.textContent).toBe(PRODUCT_NAME);
  });
  it('the mark alone has no text and takes a class', () => {
    const w = mount(<Wordmark markOnly class="big" />);
    expect(w.className).toBe('brand big');
    expect(w.textContent).toBe('');
    expect(w.querySelector('svg')).not.toBeNull();
    expect(mount(<Wordmark class="big" />).className).toBe('wordmark big');
  });
  it('renders into a container', () => {
    expect(render(<Wordmark />).container.querySelectorAll('svg').length).toBe(1);
  });
});
