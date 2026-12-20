/** @jsxImportSource preact */
import type { Preview } from '@storybook/preact-vite';
import '../web/tokens.css';
import '../web/styles.css';
import './preview.css';

// The theme toolbar: `data-theme` on <html> is what tokens.css reads, exactly as the product sets it.
// `?globals=theme:dark` in the iframe URL selects it too (the accessibility run uses that).
const preview: Preview = {
  globalTypes: {
    theme: {
      description: '配色',
      toolbar: { title: '配色', icon: 'circlehollow', items: [{ value: 'light', title: 'ライト' }, { value: 'dark', title: 'ダーク' }], dynamicTitle: true },
    },
  },
  initialGlobals: { theme: 'light' },
  decorators: [
    (Story, context) => {
      document.documentElement.dataset.theme = context.globals.theme === 'dark' ? 'dark' : 'light';
      return <Story />;
    },
  ],
  parameters: { layout: 'padded', controls: { expanded: true } },
};

export default preview;
