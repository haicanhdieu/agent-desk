import { useEffect, useRef } from 'react';

/**
 * What an Edit pane does with the keyboard: it takes the focus when it opens (and when `key` changes), and Escape
 * closes it. Put the returned ref on an element inside the pane. The screen gives the focus back when it closes.
 */
export function useEditPane(key: string, onClose: () => void) {
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const pane = mark.current?.closest('aside');
    if (!pane) return;
    pane.tabIndex = -1;
    pane.focus();
  }, [key]);
  useEffect(() => {
    // Capture phase: a dialog above the pane is still open here, and Escape is then its own.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')) return;
      // The key is used up here: the "Discard changes?" dialog this opens mounts in time to hear it and close again.
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return mark;
}
