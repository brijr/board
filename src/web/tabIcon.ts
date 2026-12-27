import { tabIcon, type Light } from "../shared/mark";

/**
 * Gives the browser's tab the same light as the logo. It goes along in the address itself, since without
 * a connection nothing can be fetched. A browser that leaves the icon alone keeps the green one.
 */
export function showInTab(light: Light): void {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
  if (!link) return;
  const href = light === "connected" ? "/favicon.svg" : `data:image/svg+xml,${encodeURIComponent(tabIcon(light))}`;
  if (link.getAttribute("href") !== href) link.setAttribute("href", href);
}
