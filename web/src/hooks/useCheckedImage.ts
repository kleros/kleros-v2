import { useEffect, useState } from "react";

import { loadCheckedImage } from "utils/imageGuard";

export type CheckedImage = { status: "loading" } | { status: "ready"; src: string } | { status: "failed" };

const useNearScreen = (element: Element | null) => {
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");

  useEffect(() => {
    if (near || !element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: "200px" }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, near]);

  return near;
};

const revoke = (src: string | null) => {
  if (src?.startsWith("blob:")) URL.revokeObjectURL(src);
};

/**
 * Runs an https image through `loadCheckedImage` once the element given to `ref` is within 200px of the viewport.
 * The fetch is aborted, and a blob: result revoked, on unmount or URL change.
 */
export const useCheckedImage = (url: string | null): CheckedImage & { ref: (element: Element | null) => void } => {
  const [element, setElement] = useState<Element | null>(null);
  const near = useNearScreen(element);
  const [result, setResult] = useState<{ url: string; image: CheckedImage } | null>(null);

  useEffect(() => {
    if (!url || !near) return;
    const controller = new AbortController();
    let checkedSrc: string | null = null;
    let active = true;
    loadCheckedImage(url, { signal: controller.signal })
      .then((src) => {
        if (!active) {
          revoke(src);
          return;
        }
        checkedSrc = src;
        setResult({ url, image: src ? { status: "ready", src } : { status: "failed" } });
      })
      .catch(() => {
        if (active) setResult({ url, image: { status: "failed" } });
      });
    return () => {
      active = false;
      controller.abort();
      revoke(checkedSrc);
      // A revoked blob must not be served if this URL comes back.
      if (checkedSrc) setResult((prev) => (prev?.url === url ? null : prev));
    };
  }, [url, near]);

  let image: CheckedImage = { status: "loading" };
  if (!url) image = { status: "failed" };
  else if (result?.url === url) image = result.image;
  return { ...image, ref: setElement };
};
