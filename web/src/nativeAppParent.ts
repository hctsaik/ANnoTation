import { isNativeAppHost } from "./host";

/** The desktop shell and Segmentation use the same parent frame. */
export function nativeAppParent() {
  const parent = window.parent;
  if (!isNativeAppHost() || parent === window) return null;

  // Chromium reports a file:// ancestor for the desktop shell, but delivers
  // its messages with the opaque origin "null". Always verify the sender too.
  const ancestor = window.location.ancestorOrigins?.[0];
  const origin = ancestor === "file://" ? "null" :
    ancestor || (document.referrer ? new URL(document.referrer).origin : "null");
  return {
    matches: (event: MessageEvent) => event.source === parent && event.origin === origin,
    send: (message: object) => parent.postMessage(message, origin === "null" ? "*" : origin),
  };
}
