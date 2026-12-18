/**
 * "Open this link?" for card links, in the app's own confirmation popup
 * instead of the browser's window.confirm (an unstyled OS dialog in the
 * desktop apps). Resolves true only on "Open"; Cancel, Escape or closing the
 * popup is false.
 */
export async function confirmLinkOpen(host: string): Promise<boolean> {
  const {default: confirmationPopup} = await import('@components/confirmationPopup');
  try {
    await confirmationPopup({
      title: 'Open link?',
      descriptionRaw: `This opens ${host} in your browser.`,
      button: {
        text: document.createTextNode('Open')
      }
    });
    return true;
  } catch{
    return false;
  }
}
