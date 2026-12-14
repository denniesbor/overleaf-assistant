// The panel does all the work. The service worker only makes the toolbar
// button (and its keyboard shortcut) open the side panel.

function openPanelOnClick() {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.warn('Could not set the side panel behavior:', error));
}

chrome.runtime.onInstalled.addListener(openPanelOnClick);
chrome.runtime.onStartup.addListener(openPanelOnClick);
openPanelOnClick();
