import { useEffect, useRef } from 'react';
import { parseHash } from './App';

/** History entries of one checkout share its address, so the step number travels in the entry's state. */
const stepOfEntry = (): number | null => {
  const step = (window.history.state as { checkoutStep?: unknown } | null)?.checkoutStep;
  return typeof step === 'number' ? step : null;
};

/**
 * Gives every checkout step its own browser history entry, so Back and Forward move between steps and
 * Back leaves checkout only from the first one. The entries under the current step are always the
 * earlier steps in order. `onMove` changes the step, or returns false to stay on the current one.
 * The returned function goes back to the current step's entry when a move `onMove` accepted could not be completed.
 */
export function useCheckoutHistory(eventId: string, step: number, enabled: boolean, onMove: (to: number) => boolean): () => void {
  const latest = useRef({ step, onMove });
  // Moving through the history takes effect later, with a popstate. Until then a second move would go too far.
  const moving = useRef<number | null>(null);
  const moveTo = useRef((from: number, to: number) => {
    moving.current = to;
    window.history.go(to - from);
  });
  // Browsers skip entries a page adds before the rider has used it. After a return from the payment page the
  // earlier steps are therefore added with the first click or key, and until then Back leaves checkout.
  const waitingForUse = useRef(false);
  const align = useRef(() => {
    if (moving.current !== null) return;
    const { step: wanted } = latest.current;
    let at = stepOfEntry();
    if (at === null) {
      at = 0;
      window.history.replaceState({ ...window.history.state, checkoutStep: 0 }, '');
    }
    waitingForUse.current = at < wanted && navigator.userActivation?.hasBeenActive === false;
    if (waitingForUse.current) return;
    for (; at < wanted; at += 1) window.history.pushState({ checkoutStep: at + 1 }, '');
    if (at > wanted) moveTo.current(at, wanted);
  });

  useEffect(() => { latest.current = { step, onMove }; });
  useEffect(() => { if (enabled) align.current(); }, [enabled, step]);
  useEffect(() => {
    if (!enabled) return;
    const onPop = () => {
      const route = parseHash(window.location.hash);
      if (route.page !== 'register' || route.eventId !== eventId) return; // Leaving checkout.
      const target = moving.current;
      moving.current = null;
      const at = stepOfEntry();
      const current = latest.current.step;
      if (at === current) return;
      if (at === null || (target !== null && target !== current)) align.current();
      // The current step's own entry still exists after a move, so staying returns to it. Adding a new one could need a click first.
      else if (target !== null || !latest.current.onMove(at)) moveTo.current(at, current);
    };
    const onUse = () => { if (waitingForUse.current) align.current(); };
    window.addEventListener('popstate', onPop);
    window.addEventListener('click', onUse, true);
    window.addEventListener('keydown', onUse, true);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('click', onUse, true);
      window.removeEventListener('keydown', onUse, true);
    };
  }, [enabled, eventId]);
  return () => {
    const at = stepOfEntry();
    if (enabled && moving.current === null && at !== null && at !== latest.current.step) moveTo.current(at, latest.current.step);
  };
}
