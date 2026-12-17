import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { EnrollNotice } from '@/components/EnrollNotice';

/**
 * the enrollment notice: what the shell shows after the oauth callbacks
 * land on /?enrolled=<mail> or /?enroll_error=<detail>. commit 6080ae7
 * deleted this component and its wiring in one unrelated sweep, and
 * nothing caught it -- these tests are the pin that says it exists and
 * behaves. no jest-dom: plain dom queries, so the suite needs no
 * matcher setup.
 */

describe('EnrollNotice', () => {
  test('renders nothing when neither prop is given', () => {
    const { container } = render(<EnrollNotice />);
    expect(container.textContent).toBe('');
  });

  test('success shows the enrolled address and the grant-stored line', () => {
    render(<EnrollNotice enrolled="new@example.com" />);
    expect(screen.getByText('enrolled')).toBeTruthy();
    expect(screen.getByText('new@example.com')).toBeTruthy();
    expect(screen.getByText(/grant stored encrypted/)).toBeTruthy();
  });

  test('failure shows the detail and that nothing was stored', () => {
    render(<EnrollNotice error="google refused the enrollment (access_denied). nothing was stored." />);
    expect(screen.getByText('enrollment failed')).toBeTruthy();
    expect(screen.getByText(/access_denied/)).toBeTruthy();
    expect(screen.getByText(/nothing was stored -- try again from the enroll buttons\./)).toBeTruthy();
  });

  test('an error wins over a success prop', () => {
    render(<EnrollNotice enrolled="new@example.com" error="something broke" />);
    expect(screen.getByText('enrollment failed')).toBeTruthy();
    expect(screen.queryByText('new@example.com')).toBeNull();
  });

  test('dismiss hides the panel and strips both params from the url', async () => {
    window.history.replaceState(null, '', '/?enrolled=new%40example.com&enroll_error=stale');
    render(<EnrollNotice enrolled="new@example.com" />);
    fireEvent.click(screen.getByLabelText('dismiss'));
    expect(window.location.search).toBe('');
    await waitFor(() => expect(screen.queryByText('new@example.com')).toBeNull(), { timeout: 3000 });
  });
});
