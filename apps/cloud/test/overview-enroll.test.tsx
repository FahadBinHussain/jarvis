import { render, screen } from '@testing-library/react';
import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { describe, expect, test, vi } from 'vitest';

/**
 * the 6080ae7 guard: the overview page must render the enrollment
 * notice for ?enrolled= / ?enroll_error=. the component alone is not
 * enough -- that commit deleted the component AND the two render sites
 * in the page, so this test renders the real page (accounts mocked
 * empty, constellation stubbed) and asserts the notice shows up.
 */

vi.mock('@/lib/mail', () => ({
  fetchAccounts: vi.fn(async () => []),
}));

vi.mock('@/lib/engine', () => ({
  shortError: (e: string) => e,
}));

vi.mock('@/components/ConstellationLazy', () => ({
  ConstellationLazy: () => null,
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode } & AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

import OverviewPage from '@/app/mails/overview/page';

describe('overview enroll notice wiring', () => {
  test('?enrolled= shows the notice with the address', async () => {
    const ui = await OverviewPage({ searchParams: Promise.resolve({ enrolled: 'new@example.com' }) });
    render(ui);
    expect(screen.getByText('new@example.com')).toBeTruthy();
    expect(screen.getByText(/grant stored encrypted/)).toBeTruthy();
  });

  test('?enroll_error= shows the failure notice', async () => {
    const ui = await OverviewPage({ searchParams: Promise.resolve({ enroll_error: 'google refused it' }) });
    render(ui);
    expect(screen.getByText('enrollment failed')).toBeTruthy();
    expect(screen.getByText(/google refused it/)).toBeTruthy();
  });

  test('no params shows no notice', async () => {
    const ui = await OverviewPage({ searchParams: Promise.resolve({}) });
    render(ui);
    expect(screen.queryByText(/grant stored encrypted/)).toBeNull();
    expect(screen.queryByText('enrollment failed')).toBeNull();
  });

  test('the microsoft button links to the engine enroll, not the dead device-code page', async () => {
    const ui = await OverviewPage({ searchParams: Promise.resolve({}) });
    render(ui);
    const button = screen.getByRole('link', { name: /continue with microsoft/i });
    expect(button.getAttribute('href')).toBe('/api/engine/enroll/microsoft');
    expect(screen.queryByRole('link', { name: /import outlook mailbox/i })).toBeNull();
    expect(document.body.innerHTML).not.toContain('/outlook-import');
  });
});
