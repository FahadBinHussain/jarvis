import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Checklists } from '@/components/Checklists';
import type { ChecklistCollection } from '@/lib/checklists';

const collection: ChecklistCollection = {
  checklists: [
    {
      id: 'android-app',
      name: 'Android app checklist',
      nodes: [
        {
          id: 'ota',
          label: 'OTA updates',
          done: false,
          children: [
            { id: 'ota-1', label: 'Manifest endpoint', done: false, children: [] },
            { id: 'ota-2', label: 'SHA-256 verified download', done: false, children: [] },
          ],
        },
        { id: 'solo', label: 'A lone entry', done: false, children: [] },
      ],
    },
    { id: 'other', name: 'Second checklist', nodes: [] },
  ],
};

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('network down'))),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Checklists delete confirmation', () => {
  it('a leaf delete asks first and Cancel keeps the entry', async () => {
    render(<Checklists initial={collection} />);
    expect(await screen.findByText('A lone entry')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('delete A lone entry'));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(screen.getByText('"A lone entry" will be gone.')).toBeTruthy();
    // the entry is still there while the dialog is open.
    expect(screen.getByText('A lone entry')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText('A lone entry')).toBeTruthy();
  });

  it('confirming the dialog deletes the leaf entry', async () => {
    render(<Checklists initial={collection} />);
    fireEvent.click(screen.getByLabelText('delete A lone entry'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('A lone entry')).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('a parent delete names its sub-entries', async () => {
    render(<Checklists initial={collection} />);
    fireEvent.click(screen.getByLabelText('delete OTA updates'));
    expect(
      screen.getByText('"OTA updates" and its 2 sub-entries will be gone.'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('OTA updates')).toBeNull());
    expect(screen.queryByText('Manifest endpoint')).toBeNull();
  });

  it('a checklist delete asks first and Cancel keeps it', async () => {
    render(<Checklists initial={collection} />);
    await screen.findByText('OTA updates');
    fireEvent.click(screen.getByRole('tab', { name: /Second checklist/ }));
    fireEvent.click(screen.getByLabelText('delete checklist Second checklist'));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(screen.getByText('"Second checklist" and its 0 items will be gone.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('tab', { name: /Second checklist/ })).toBeTruthy();
  });
});
