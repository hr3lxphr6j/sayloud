import { render } from 'preact';
import { browser } from 'wxt/browser';
import { OPEN_SETTINGS } from '~/lib/open-settings';
import { SettingsStore } from '~/lib/settings-store';
import { ReaderController } from './reader.content/ReaderController';
import { ReaderPanel } from './reader.content/ReaderPanel';
import styles from './reader.content/styles.css?inline';

/** Stable handle for the tests, and the guard against mounting twice. */
const HOST_ID = 'sayloud-host';

export default defineContentScript({
  matches: ['<all_urls>'],
  // Injected by the service worker on a toolbar click, so the extension holds
  // no standing access to any page until the reader asks for it.
  registration: 'runtime',
  cssInjectionMode: 'manual',

  async main(ctx) {
    // Clicking the icon again must not stack a second player.
    if (document.getElementById(HOST_ID)) return;

    const settings = new SettingsStore(browser.storage.local, browser.storage.onChanged);

    // The starting rate is read here rather than inside the mount: the reader
    // announces a `load` command the moment it connects, and that command is
    // the only chance to hand it a rate.
    const initialRate = await settings
      .load()
      .then((loaded) => loaded.rate)
      .catch((error: unknown) => {
        console.error('[SayLoud] cannot read the saved settings', error);
        return undefined;
      });

    const ui = await createShadowRootUi(ctx, {
      name: 'sayloud-player',
      position: 'inline',
      anchor: 'body',
      append: 'last',
      css: styles,
      onMount: (container, _shadow, shadowHost) => {
        shadowHost.id = HOST_ID;

        const controller = new ReaderController(shadowHost, { initialRate, settings });
        controller.connect();
        render(
          <ReaderPanel
            controller={controller}
            settings={settings}
            host={shadowHost}
            onOpenSettings={() => {
              // Sent synchronously: `sidePanel.open()` in the worker needs the
              // click's transient activation, which an `await` here would spend.
              // The reply is not needed, but a rejection is: an extension
              // context reloaded under this page rejects here, and an
              // unhandled rejection in a content script is invisible.
              void browser.runtime.sendMessage({ type: OPEN_SETTINGS }).catch((error: unknown) => {
                console.warn('[SayLoud] cannot ask for the settings panel', error);
              });
            }}
            onClose={() => ui.remove()}
          />,
          container
        );

        /**
         * Take the reader off the page, whichever way it was closed.
         *
         * Returned from `onMount` so the `onRemove` callback WXT keeps for
         * `ui.remove()` gets the same teardown that `pagehide` runs — the close
         * button, the extension being reloaded and the page navigating away all
         * end here.
         */
        const teardown = () => {
          // `{ once: true }` only removes the listener when it fires, so a
          // reader closed by its own button would otherwise keep a handler on
          // the page for as long as the page lives.
          window.removeEventListener('pagehide', teardown);
          // `ui.remove()` takes the shadow host out of the page, not the tree
          // inside it: unmounting is what runs the panel's effect cleanups and
          // drops the settings subscription, the caption window's timers and
          // the whole extracted document.
          render(null, container);
          // Last: the controller owns the port, the page listeners and the
          // highlight, and stops playback on the way out.
          controller.dispose();
        };

        // Ensure cleanup on page navigation: `pagehide` fires before the page
        // unloads, giving us a chance to stop playback and disconnect cleanly.
        window.addEventListener('pagehide', teardown, { once: true });

        return teardown;
      },
      onRemove: (teardown) => teardown?.(),
    });

    ui.mount();
  },
});
