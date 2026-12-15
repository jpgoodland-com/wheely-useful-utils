"use client";

import { useId, useRef } from "react";
import { X } from "lucide-react";
import styles from "./Modal.module.css";
import { useDialog } from "./useDialog";

/**
 * Accessible dialog: Escape and backdrop click close it, focus is trapped
 * inside while open and returned to the trigger afterwards. Initial focus goes
 * to an element with `data-autofocus`, else the first control in the body.
 */
export function Modal({ title, subtitle, onClose, children, footer, size = "md" }) {
  const titleId = useId();
  const dialogRef = useRef(null);
  const bodyRef = useRef(null);
  useDialog(dialogRef, onClose, { initialFocusRoot: bodyRef });

  return (
    // Clicking the backdrop is a mouse shortcut; keyboard users have Escape.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      className={styles.overlay}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={`${styles.modal} ${styles[size] || styles.md}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className={styles.header}>
          <div>
            <h2 id={titleId} className={styles.title}>
              {title}
            </h2>
            {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
          </div>
          <button type="button" className={styles.closeBtn} onClick={onClose} aria-label="Close dialog">
            <X size={20} />
          </button>
        </div>
        <div ref={bodyRef} className={styles.body}>
          {children}
        </div>
        {footer && <div className={styles.footer}>{footer}</div>}
      </div>
    </div>
  );
}
