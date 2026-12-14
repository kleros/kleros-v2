import { act } from "react";

import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useCheckedImage } from "./useCheckedImage";

const loadCheckedImage = vi.hoisted(() => vi.fn<(url: string | null) => Promise<string | null>>());
vi.mock("utils/imageGuard", () => ({ loadCheckedImage }));

describe("useCheckedImage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    loadCheckedImage.mockReset();
  });

  it("revokes a blob: result on unmount", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    loadCheckedImage.mockResolvedValue("blob:checked");
    const { result, unmount } = renderHook(() => useCheckedImage("https://other.example/x.png"));
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", src: "blob:checked" }));
    unmount();
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:checked"));
  });

  it("does not revoke a gateway URL", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const url = "https://cdn.kleros.link/ipfs/QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o";
    loadCheckedImage.mockResolvedValue(url);
    const { result, unmount } = renderHook(() => useCheckedImage(url));
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", src: url }));
    unmount();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("does not return the previous URL's image after the URL changes", async () => {
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    loadCheckedImage.mockResolvedValueOnce("blob:first").mockReturnValueOnce(new Promise(() => {}));
    const { result, rerender } = renderHook(({ url }) => useCheckedImage(url), {
      initialProps: { url: "https://other.example/a.png" },
    });
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", src: "blob:first" }));
    rerender({ url: "https://other.example/b.png" });
    expect(result.current).toMatchObject({ status: "loading" });
  });

  it("does not serve a revoked blob when the URL comes back", async () => {
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    loadCheckedImage
      .mockResolvedValueOnce("blob:first")
      .mockReturnValueOnce(new Promise(() => {}))
      .mockReturnValueOnce(new Promise(() => {}));
    const a = "https://other.example/a.png";
    const { result, rerender } = renderHook(({ url }) => useCheckedImage(url), { initialProps: { url: a } });
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", src: "blob:first" }));
    rerender({ url: "https://other.example/b.png" });
    rerender({ url: a });
    expect(result.current).toMatchObject({ status: "loading" });
  });

  it("revokes a blob that resolves after unmount", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let resolve: (src: string) => void = () => {};
    loadCheckedImage.mockReturnValue(new Promise((r) => (resolve = r)));
    const { unmount } = renderHook(() => useCheckedImage("https://other.example/late.png"));
    await waitFor(() => expect(loadCheckedImage).toHaveBeenCalled());
    unmount();
    await act(async () => resolve("blob:late"));
    expect(revoke).toHaveBeenCalledWith("blob:late");
  });

  it("aborts its check on unmount", async () => {
    let signal: AbortSignal | undefined;
    loadCheckedImage.mockImplementation(((_url: string | null, options?: { signal?: AbortSignal }) => {
      signal = options?.signal;
      return new Promise(() => {});
    }) as never);
    const { unmount } = renderHook(() => useCheckedImage("https://other.example/slow.png"));
    await waitFor(() => expect(signal).toBeDefined());
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it("shares one check per URL and revokes its blob after the last user leaves", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    loadCheckedImage.mockResolvedValue("blob:shared");
    const url = "https://other.example/shared.png";
    const first = renderHook(() => useCheckedImage(url));
    const second = renderHook(() => useCheckedImage(url));
    await waitFor(() => expect(second.result.current).toMatchObject({ status: "ready", src: "blob:shared" }));
    expect(loadCheckedImage).toHaveBeenCalledTimes(1);
    first.unmount();
    await new Promise((r) => setTimeout(r, 0));
    expect(revoke).not.toHaveBeenCalled();
    second.unmount();
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:shared"));
  });

  it("ignores a released check that resolves after the same URL mounts again", async () => {
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let resolveFirst: (src: string) => void = () => {};
    loadCheckedImage
      .mockReturnValueOnce(new Promise((r) => (resolveFirst = r)))
      .mockReturnValueOnce(new Promise(() => {}))
      .mockReturnValueOnce(new Promise(() => {}));
    const a = "https://other.example/again.png";
    const { result, rerender } = renderHook(({ url }) => useCheckedImage(url), { initialProps: { url: a } });
    await waitFor(() => expect(loadCheckedImage).toHaveBeenCalledTimes(1));
    rerender({ url: "https://other.example/between.png" });
    rerender({ url: a });
    await act(async () => resolveFirst("blob:stale"));
    expect(result.current).toMatchObject({ status: "loading" });
  });

  it("fails when the loader rejects", async () => {
    loadCheckedImage.mockRejectedValue(new Error("boom"));
    const { result } = renderHook(() => useCheckedImage("https://other.example/x.png"));
    await waitFor(() => expect(result.current).toMatchObject({ status: "failed" }));
  });

  it("fails without loading when there is no URL", () => {
    const { result } = renderHook(() => useCheckedImage(null));
    expect(result.current).toMatchObject({ status: "failed" });
    expect(loadCheckedImage).not.toHaveBeenCalled();
  });

  it("waits until the element is near the screen", async () => {
    let notify: (entries: Partial<IntersectionObserverEntry>[]) => void = () => {};
    const observe = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      vi.fn(function (this: unknown, callback: typeof notify, options: IntersectionObserverInit) {
        notify = callback;
        expect(options.rootMargin).toBe("200px");
        return { observe, disconnect: vi.fn() };
      })
    );
    loadCheckedImage.mockResolvedValue("blob:checked");
    const { result } = renderHook(() => useCheckedImage("https://other.example/x.png"));
    act(() => result.current.ref(document.createElement("img")));
    expect(observe).toHaveBeenCalled();
    expect(loadCheckedImage).not.toHaveBeenCalled();

    act(() => notify([{ isIntersecting: true }]));
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", src: "blob:checked" }));
  });
});
