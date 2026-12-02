// ESLint flat config (Wave 1 platform stream). Type-aware rules that catch the bugs a typecheck cannot: a promise nobody
// awaits, an async function handed to something that ignores its promise, a type import that is really a runtime import.
// They are WARNINGS everywhere for now, so the existing code base and the parallel branches stay green. Only the folders
// in NEW_FOLDERS (code written after this config) are held to errors. When a folder's warnings reach zero, add it to the list.
//
// Needs these root devDependencies (the integrator adds them with pnpm, exact pins):
//   eslint@^9, typescript-eslint@^8, globals@^16, eslint-plugin-react-hooks@^5
// The core 'recommended' set is left out on purpose: its no-unused-vars and no-redeclare misfire on TypeScript (about 950
// false alarms), and the compiler covers undefined names.
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

const NEW_FOLDERS = [
  'apps/daemon/src/reader/**',
  'apps/daemon/src/notify/**',
  'apps/daemon/src/briefing/**',
  'apps/daemon/src/content/**',
  'apps/web/src/voice/**',
]

const typeAwareRules = {
  '@typescript-eslint/no-floating-promises': 'warn',
  '@typescript-eslint/no-misused-promises': 'warn',
  '@typescript-eslint/consistent-type-imports': ['warn', { fixStyle: 'separate-type-imports' }],
}

export default tseslint.config(
  // existing code carries eslint-disable lines for rules this config does not enable
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dist-single/**',
      '**/coverage/**',
      '**/.worktrees/**',
      'atlas/**', // the Atlas clone that sits here on the owner's PC (git-ignored): not this project's code
      'unity/**',
      'scripts/**',
      '**/vitest.config.ts',
      'spikes/**',
      'docs/**',
      '**/*.mjs',
      '**/*.js',
      '**/*.cjs',
    ],
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    extends: [tseslint.configs.base],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      ...typeAwareRules,
      'react-hooks/rules-of-hooks': 'warn',
      'react-hooks/exhaustive-deps': 'warn',
      // the TypeScript compiler already reports undefined names
      'no-undef': 'off',
    },
  },
  {
    files: NEW_FOLDERS,
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'separate-type-imports' }],
    },
  },
  {
    // the config file itself is plain JavaScript and has no tsconfig
    files: ['eslint.config.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
)
