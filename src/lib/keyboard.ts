/** The parts of a React or DOM keydown event that `submitFormOnModEnter` reads. */
export interface ModEnterKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean };
  preventDefault: () => void;
  currentTarget: { form: HTMLFormElement | null };
}

/** keyCode browsers report for keydown events while an IME is composing text. */
const IME_PROCESS_KEY_CODE = 229;

/**
 * Submit the enclosing command form on Ctrl+Enter or Cmd+Enter. Ignores IME
 * composition, Shift, Alt and auto-repeat so a held key or a confirmed IME
 * candidate never launches a Run.
 */
export function submitFormOnModEnter(event: ModEnterKeyEvent): boolean {
  if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) {
    return false;
  }
  if (
    event.nativeEvent?.isComposing === true ||
    event.keyCode === IME_PROCESS_KEY_CODE ||
    event.shiftKey ||
    event.altKey ||
    event.repeat
  ) {
    return false;
  }
  event.preventDefault();
  event.currentTarget.form?.requestSubmit();
  return true;
}

/**
 * Next option index for a roving-tabindex radio group: Arrow Right/Down moves
 * forward, Arrow Left/Up moves back (both wrap), Home and End jump to the ends.
 * Returns null for any other key or an empty group.
 */
export function getRovingIndex(
  key: string,
  currentIndex: number,
  count: number,
): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (currentIndex + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (currentIndex - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** Automatically activate and focus the next tab in a horizontal tablist. */
export function handleTabListKeyDown(
  event: import("react").KeyboardEvent<HTMLElement>,
): void {
  if (event.key === "ArrowUp" || event.key === "ArrowDown") return;
  const tabs = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  );
  const index = tabs.findIndex((tab) => tab === event.target);
  if (index === -1) return;
  const next = getRovingIndex(event.key, index, tabs.length);
  if (next === null) return;
  event.preventDefault();
  tabs[next].focus();
  tabs[next].click();
}

/** Focus a newly mounted inline confirmation without moving the page. */
export function focusOnFinePointer(element: HTMLElement | null): void {
  if (element && window.matchMedia("(pointer: fine)").matches) {
    element.focus({ preventScroll: true });
  }
}
