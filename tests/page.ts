import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

const none = () => {};

/** As much of a page as React needs to run something that draws nothing, with its effects. Returns how to run it again, and end it. */
export async function runHook(hook: () => void): Promise<{ again: () => Promise<void>; end: () => Promise<void> }> {
  const doc = { nodeType: 9, hidden: false, body: null, activeElement: null, addEventListener: none, removeEventListener: none };
  const at = { nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, addEventListener: none, removeEventListener: none };
  const before = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: doc,
    window: Object.assign(Object.create(globalThis), { document: doc, addEventListener: none, removeEventListener: none, HTMLIFrameElement: class {} }),
  });
  Object.assign(doc, { defaultView: window });
  const Hook = () => (hook(), null);
  const root = createRoot(at as unknown as Element);
  const again = () => act(async () => root.render(createElement(Hook)));
  await again();
  return {
    again,
    end: async () => {
      await act(async () => root.unmount());
      Object.assign(globalThis, before, { IS_REACT_ACT_ENVIRONMENT: false });
    },
  };
}
