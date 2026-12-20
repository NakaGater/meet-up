import type { StorybookConfig } from '@storybook/preact-vite';

// Storybook for the design system (docs: "デザインシステム" page). Stories live next to the components in web/src/ui;
// nothing in here is part of the production bundle (scripts/build-web.mjs bundles only the entries it names).
const config: StorybookConfig = {
  stories: ['../web/src/ui/**/*.stories.tsx'],
  framework: '@storybook/preact-vite',
  core: { disableTelemetry: true, disableWhatsNewNotifications: true },
  addons: [],
};

export default config;
