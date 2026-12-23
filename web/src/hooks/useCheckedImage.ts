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

type SharedCheck = { result: Promise<string | null>; controller: AbortController; users: number };

/**
 * One check per URL, shared by every component showing it, so a page that repeats an image downloads and keeps one
 * copy. The check is aborted, and its blob revoked, when the last user releases it.
 */
const sharedChecks = new Map<string, SharedCheck>();

const acquireCheck = (url: string): Promise<string | null> => {
  let check = sharedChecks.get(url);
  if (!check) {
    const controller = new AbortController();
    check = { result: loadCheckedImage(url, { signal: controller.signal }), controller, users: 0 };
    sharedChecks.set(url, check);
  }
  check.users++;
  return check.result;
};

const releaseCheck = (url: string) => {
  const check = sharedChecks.get(url);
  if (!check || --check.users > 0) return;
  sharedChecks.delete(url);
  check.controller.abort();
  check.result.then(revoke, () => {});
};

/**
 * Runs an https image through `loadCheckedImage` once the element given to `ref` is within 200px of the viewport.
 * The check is shared per URL; the last user to unmount or change URL aborts it and revokes its blob.
 */
export const useCheckedImage = (url: string | null): CheckedImage & { ref: (element: Element | null) => void } => {
  const [element, setElement] = useState<Element | null>(null);
  const near = useNearScreen(element);
  const [result, setResult] = useState<{ url: string; image: CheckedImage } | null>(null);

  useEffect(() => {
    if (!url || !near) return;
    let active = true;
    acquireCheck(url)
      .then((src) => {
        if (active) setResult({ url, image: src ? { status: "ready", src } : { status: "failed" } });
      })
      .catch(() => {
        if (active) setResult({ url, image: { status: "failed" } });
      });
    return () => {
      active = false;
      releaseCheck(url);
      // The blob may be revoked once released, so it must not be served if this URL comes back.
      setResult((prev) => (prev?.url === url ? null : prev));
    };
  }, [url, near]);

  let image: CheckedImage = { status: "loading" };
  if (!url) image = { status: "failed" };
  else if (result?.url === url) image = result.image;
  return { ...image, ref: setElement };
};
