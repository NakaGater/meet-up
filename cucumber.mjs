// Cucumber configuration (`npm run bdd`, run through bdd/run.mjs, which starts the system under test first).
// The feature files are Japanese Gherkin under features/<area>/; the TypeScript step definitions and the
// World live in features/steps and features/support (loaded through tsx, see bdd/run.mjs).
export default {
  import: ['features/support/**/*.ts', 'features/steps/**/*.ts'],
  format: [
    'pretty',
    'json:reports/bdd.json',
    'message:reports/bdd.ndjson',
    'html:reports/bdd.html',
  ],
  formatOptions: { snippetInterface: 'async-await' },
  strict: true,
};
