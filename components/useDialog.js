"use client";

import { useEffect, useRef } from "react";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Keyboard and focus behaviour for a modal dialog (WCAG 2.1.2, 2.4.3):
 * Escape calls onClose, Tab stays inside the dialog, the page behind
 * doesn't scroll, and focus returns to whatever opened the dialog when it
 * closes. Initial focus goes to an element with `data-autofocus`, else the
 * first control inside `initialFocusRoot` (default: the dialog), else the
 * dialog itself (give it tabIndex={-1}).
 */
export function useDialog(dialogRef, onClose, { initialFocusRoot } = {}) {
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const previouslyFocused = document.activeElement;
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    const root = initialFocusRoot?.current || dialog;
    (dialog.querySelector("[data-autofocus]") || root.querySelector(FOCUSABLE) || dialog).focus();

    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const nodes = [...dialog.querySelectorAll(FOCUSABLE)];
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = overflow;
      previouslyFocused?.focus?.();
    };
    // Runs once per opening; onClose is read through a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
