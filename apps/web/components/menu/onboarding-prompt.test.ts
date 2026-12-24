import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { OnboardingPrompt } from './onboarding-prompt';
vi.mock('../../app/menu/executive/actions', () => ({ onboardingSeenAction: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

describe('onboarding prompt', () => {
  it('renders Quick Start, Academy and Skip once; nothing when already seen', () => {
    const html = renderToStaticMarkup(createElement(OnboardingPrompt, { show: true, quickStart: true }));
    expect(html).toContain('Quick Start sandbox'); expect(html).toContain('GM Academy'); expect(html).toContain('Skip');
    expect(renderToStaticMarkup(createElement(OnboardingPrompt, { show: true, quickStart: false }))).not.toContain('Quick Start sandbox');
    expect(renderToStaticMarkup(createElement(OnboardingPrompt, { show: false, quickStart: true }))).toBe('');
  });
});
