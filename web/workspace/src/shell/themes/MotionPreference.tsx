import { createContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

type Motion = 'system' | 'off';

// One non-sensitive, origin-local preference. A private window or blocked
// storage must never prevent a change from taking effect in this document.
function preference(write?: Motion) {
  return new Promise<Motion>((resolve, reject) => {
    const request = indexedDB.open('owncore.appearance', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('preferences');
    request.onerror = request.onblocked = () => reject();
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('preferences', write ? 'readwrite' : 'readonly');
        const store = tx.objectStore('preferences');
        if (write) store.put(write, 'motion');
        const value = store.get('motion');
        tx.oncomplete = () => resolve(value.result === 'off' ? 'off' : 'system');
        tx.onabort = () => reject();
      } catch { reject(); }
      finally { db.close(); }
    };
  });
}

export const MotionContext = createContext({
  motion: 'system' as Motion, unavailable: false, change: (_value: Motion) => {},
});

export function MotionPreference({ children }: { children: ReactNode }) {
  const [motion, setMotion] = useState<Motion>();
  const [unavailable, setUnavailable] = useState(false);
  const version = useRef(0);
  useEffect(() => {
    let live = true;
    void preference().then(value => {
      if (live && !version.current) setMotion(value);
    }, () => {
      if (live && !version.current) { setMotion('system'); setUnavailable(true); }
    });
    return () => { live = false; };
  }, []);
  useLayoutEffect(() => {
    const root = document.documentElement;
    // Remain still until the stored choice is known, including on reload.
    root.dataset.motion = motion ?? 'pending';
    return () => { delete root.dataset.motion; };
  }, [motion]);

  function change(value: Motion) {
    const current = ++version.current;
    setMotion(value);
    void preference(value).then(() => {
      if (current === version.current) setUnavailable(false);
    }, () => {
      if (current === version.current) setUnavailable(true);
    });
  }
  return <MotionContext.Provider value={{ motion: motion ?? 'system', change, unavailable }}>
    {children}
  </MotionContext.Provider>;
}
