import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { Ovr } from './ui';

it('shows signed season changes as superscripts and leaves unchanged ratings plain', () => {
  const render = (change: number | null) => renderToStaticMarkup(createElement(Ovr, { value: 87, change }));
  expect(render(2)).toContain('<sup class="ovr-change positive">');
  expect(render(2)).toContain('+2 since season start');
  expect(render(-1)).toContain('<sup class="ovr-change danger">');
  expect(render(-1)).toContain('−1 since season start');
  expect(render(0)).not.toContain('<sup');
  expect(render(null)).not.toContain('<sup');
});
