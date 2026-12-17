import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { FramedSignInNote } from '@/components/framed-signin-note';

/**
 * the login page's framed warning: google 403s oauth inside a frame,
 * so when the monitor embeds /login the button cannot work. top-level
 * this renders nothing; framed it says so and links out to a new tab.
 */

describe('FramedSignInNote', () => {
  afterEach(() => {
    // jsdom: window.top === window.self by default; the framed case
    // below redefines it, so restore the default after each test.
    Object.defineProperty(window, 'top', { value: window.self, configurable: true });
  });

  test('top-level renders nothing', () => {
    const { container } = render(<FramedSignInNote />);
    expect(container.textContent).toBe('');
  });

  test('framed shows the warning and a new-tab link to this page', () => {
    Object.defineProperty(window, 'top', { value: {}, configurable: true });
    render(<FramedSignInNote />);
    expect(screen.getByRole('note')).toBeTruthy();
    expect(screen.getByText(/does not work inside the monitor frame/)).toBeTruthy();
    const link = screen.getByRole('link', { name: /open this page in its own tab/ });
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('href')).toBe(window.location.href);
  });
});
