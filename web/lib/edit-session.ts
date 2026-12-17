/**
 * One in-place edit of a piece of a notebook: from focus to leaving it.
 *
 * Enter or leaving (blur, Tab, a click elsewhere) saves; Esc cancels and
 * the piece goes back to what it said when editing began. Visiting a
 * piece without changing it saves nothing, so it is never marked edited.
 *
 * Pure, so the rule is tested without a browser; the editable answer
 * (`components/notebook/editable-answer.tsx`) drives it with innerHTML.
 */

export type LeaveKey = "Escape" | "Enter" | "blur";

export interface EditSession {
  /** Focus: remember the value editing starts from. */
  begin(value: string): void;
  /**
   * Leaving. `save`: write `value` back. `revert`: put the piece back
   * to the value editing began with (Esc after a change).
   */
  end(value: string, how: LeaveKey): { save: boolean; revert: boolean };
  readonly active: boolean;
}

export function editSession(): EditSession {
  let before: string | null = null;
  return {
    begin(value) {
      before = value;
    },
    end(value, how) {
      const was = before;
      before = null;
      if (was === null) return { save: false, revert: false };
      const changed = value !== was;
      if (how === "Escape") return { save: false, revert: changed };
      return { save: changed, revert: false };
    },
    get active() {
      return before !== null;
    },
  };
}
