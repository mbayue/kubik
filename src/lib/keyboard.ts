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
