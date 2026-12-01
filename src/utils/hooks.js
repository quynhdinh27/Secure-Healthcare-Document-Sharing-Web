import { useEffect, useRef, useState } from 'react';

function sameDeps(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/**
 * Chạy fn khi deps đổi; trả {data, loading, error, reload}.
 * Đồng bộ hóa theo deps NGAY TRONG RENDER (synchronous key check) để không bao giờ nhấp nháy data của route cũ!
 */
export function useAsync(fn, deps = []) {
  const [s, setS] = useState({ data: null, loading: true, error: null, deps });
  const [tick, setTick] = useState(0);
  const seqRef = useRef(0);

  const staleForCurrentDeps = !sameDeps(s.deps, deps);

  useEffect(() => {
    const seq = ++seqRef.current;
    let alive = true;
    const currentDeps = [...deps];
    setS((prev) => (
      sameDeps(prev.deps, currentDeps)
        ? { ...prev, loading: true, error: null }
        : { data: null, loading: true, error: null, deps: currentDeps }
    ));
    fn().then(
      (data) => {
        if (alive && seqRef.current === seq) setS({ data, loading: false, error: null, deps: currentDeps });
      },
      (error) => {
        if (alive && seqRef.current === seq) setS({ data: null, loading: false, error, deps: currentDeps });
      },
    );
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  if (staleForCurrentDeps) {
    return { data: null, loading: true, error: null, reload: () => setTick((t) => t + 1) };
  }
  return { data: s.data, loading: s.loading, error: s.error, reload: () => setTick((t) => t + 1) };
}

export const rememberFolder = (id) => sessionStorage.setItem('medshare.lastFolder', id);
export const lastFolder = () => sessionStorage.getItem('medshare.lastFolder');
