import { useEffect, useRef, type KeyboardEvent } from 'react';

const FOCUSABLE = 'a[href], input, select, textarea, button, [tabindex]:not([tabindex="-1"])';

/**
 * Keyboard behaviour for a hand-rolled modal: focus moves in, Tab stays in, Escape closes,
 * and focus returns to the opener. Put `ref` (with tabIndex -1) on the card and `onKeyDown` on the backdrop.
 * Mount it only while the dialog is open.
 */
export function useDialogFocus(onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => opener?.focus();
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; } // preventDefault keeps the pause menu closed
    if (e.key !== 'Tab') return;
    const items = [...ref.current!.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.matches(':disabled'));
    const edge = e.shiftKey ? items[0] : items[items.length - 1];
    if (document.activeElement === edge || document.activeElement === ref.current || !items.length) {
      e.preventDefault();
      (e.shiftKey ? items[items.length - 1] : items[0])?.focus();
    }
  };
  return { ref, onKeyDown };
}
