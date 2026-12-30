/**
 * jsdom has no HTMLDialogElement.showModal or close. This gives it the part a component test can see: the open
 * attribute and the close event. Focus movement, the inert page and Escape are the browser's and are checked there.
 */
export function installDialogShim(): void {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: unknown };
  if (typeof proto.showModal === "function") return;
  proto.showModal = function showModal(this: HTMLDialogElement): void {
    this.setAttribute("open", "");
  };
  proto.close = function close(this: HTMLDialogElement): void {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
}
