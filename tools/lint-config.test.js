const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { ESLint } = require('eslint');

const root = path.join(__dirname, '..');
const lint = new ESLint({ cwd: root });
const check = async source => (await lint.lintText(source, {
  filePath: path.join(root, 'client/src/lint-fixture.jsx')
}))[0].messages;
const has = (messages, rule) => messages.some(message => message.ruleId === rule);

test('lint retains core correctness and style checks', async () => {
  const messages = await check('export const sample = missingName\nexport const text = "hello"\n');
  assert.ok(has(messages, 'no-undef'));
  assert.ok(has(messages, '@stylistic/quotes'));
  assert.ok(has(messages, '@stylistic/semi'));
});

test('lint retains legacy correctness and formatting protections', async () => {
  const messages = await check('if (true) { function hidden() {} }\nconst n = new Symbol();;\nfunction f() {\n \treturn n;\n}\nexport default f;');
  for (const rule of ['no-inner-declarations', 'no-new-native-nonconstructor',
    '@stylistic/no-extra-semi', '@stylistic/no-mixed-spaces-and-tabs']) assert.ok(has(messages, rule), rule);
});

test('lint retains important React JSX checks', async () => {
  const messages = await check(`export default function View() {
    return <a class="bad" href="https://example.test" target="_blank" title="a" title="b">don't</a>;
  }`);
  for (const rule of ['react/jsx-no-duplicate-props', 'react/jsx-no-target-blank',
    'react/no-unknown-property', 'react/no-unescaped-entities']) assert.ok(has(messages, rule), rule);
  const keys = await check('export default function View() { return [<div />]; }');
  assert.ok(has(keys, 'react/jsx-key'));
});

test('lint retains deprecated React API detection', async () => {
  const messages = await check(`import React from 'react';
    export class Legacy extends React.Component {
      componentWillMount() {}
      render() { return <div />; }
    }`);
  assert.ok(has(messages, 'react/no-deprecated'));
});

test('a component used in JSX is not reported unused', async () => {
  const messages = await check('const Widget = () => <div />; export default () => <Widget />;');
  assert.equal(has(messages, 'no-unused-vars'), false);
});
