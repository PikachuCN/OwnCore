/** Transient menus must not remain armed in a background tab. Do not
 * use this for dialogs or editors, which can own unsaved input. */
export function dismissOnBlur(dismiss: () => void) {
  const visibility = () => { if (document.hidden) dismiss(); };
  window.addEventListener('blur', dismiss);
  document.addEventListener('visibilitychange', visibility);
  return () => {
    window.removeEventListener('blur', dismiss);
    document.removeEventListener('visibilitychange', visibility);
  };
}
