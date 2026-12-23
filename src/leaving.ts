// A page of the site with something to lose is asked before another one takes
// its place. The router asks: a page's own "hashchange" listener would come
// after it, when the page is already gone.

let ask: (() => boolean) | null = null;

/** Have `fn` say whether the page may be left; the result takes it back. */
export function beforeLeaving(fn: () => boolean): () => void {
  ask = fn;
  return () => {
    if (ask === fn) ask = null;
  };
}

export const mayLeave = () => !ask || ask();
