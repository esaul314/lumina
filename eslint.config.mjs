import { readFileSync } from 'node:fs';
import js from '@eslint/js';
import stylistic from '@stylistic/eslint-plugin';
import react from '@ysknsid25/eslint-plugin-react';
import globals from 'globals';

const clientLock = JSON.parse(readFileSync(new URL('./client/package-lock.json', import.meta.url), 'utf8'));
const reactVersion = clientLock.packages['node_modules/react']?.version;
if (!reactVersion) throw new Error('The client lockfile must specify the React version');

// ponytail: one flat config replaces the obsolete legacy ESLint setup.
export default [
  { ignores: ['.agents/**', 'client/dist/**', '**/node_modules/**', '**/*.cjs', '**/*.mjs', '**/.*'] },
  js.configs.recommended,
  react.configs.flat.recommended,
  react.configs.flat['jsx-runtime'],
  {
    files: ['**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser, ...globals.node, ...globals.commonjs }
    },
    settings: { react: { version: reactVersion } },
    plugins: { '@stylistic': stylistic },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
      // Keep the prior lint contract; some caught errors are deliberately redacted.
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
      'no-undef': 'error',
      'no-console': 'off',
      'no-empty': 'warn',
      'no-inner-declarations': ['error', 'functions', { blockScopedFunctions: 'disallow' }],
      '@stylistic/no-extra-semi': 'error',
      '@stylistic/no-mixed-spaces-and-tabs': 'error',
      '@stylistic/semi': ['warn', 'always'],
      '@stylistic/quotes': ['warn', 'single', { avoidEscape: true }],
      'react/prop-types': 'off'
    }
  }
];
