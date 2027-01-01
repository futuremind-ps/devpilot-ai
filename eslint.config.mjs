// ESLint flat config — DevPilot AI (Phase 10, W4).
//
// STATUS: config only. The packages imported below are NOT in
// package-lock.json yet, so `npx eslint .` will fail with a module
// resolution error until the coordinator adds the devDependencies
// listed in docs/phase10-infra.md (eslint, @eslint/js,
// typescript-eslint, globals, @next/eslint-plugin-next,
// eslint-config-prettier). CI detects the packages in the lockfile
// and only then turns this into a gate; it never installs ad-hoc
// unpinned copies. This file deliberately does NOT swallow missing
// imports — a silently degraded lint would be a fake gate.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import nextPlugin from '@next/eslint-plugin-next';
import prettierConfig from 'eslint-config-prettier';
import globals from 'globals';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/coverage/**',
      'apps/mobile/**', // Expo app: lint separately with its own config
      '**/*.d.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      // AGENTS.md: no `any` without a justifying comment. Warn first;
      // promote to error after the first triage pass.
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-empty-object-type': 'off',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'smart'],
      'prefer-const': 'error',
    },
  },
  {
    // Next.js app: framework rules (image/link/script usage, etc.).
    files: ['apps/web/**/*.{ts,tsx,js,jsx,mjs}'],
    plugins: { '@next/next': nextPlugin },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
    },
  },
  {
    // Node test files + scripts: plain JS/MJS, node globals only.
    files: ['**/test/**/*.{js,mjs,cjs}', 'scripts/**/*.{js,mjs,cjs}'],
    languageOptions: { globals: { ...globals.node } },
    rules: { 'no-console': 'off' },
  },
  // Must stay last: disables stylistic rules that fight Prettier.
  prettierConfig,
];
