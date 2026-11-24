/**
 * The leave dialog as a lazy component that can't strand a question. If
 * its chunk fails to load (a network error, or the hub was updated from
 * another tab so this tab's chunks are gone) or takes too long, the error
 * component asks with the browser's confirm instead (askWithoutDialog), so
 * Back, closing Settings and the nav still answer. It runs on every mount,
 * so each later question asks too.
 */
import { defineAsyncComponent, defineComponent, onMounted, type Component } from 'vue';
import { askWithoutDialog } from './leave';

const AskWithoutDialog = defineComponent({
  name: 'LeaveDialogFallback',
  setup() {
    onMounted(askWithoutDialog);
    return () => null;
  },
});

export function lazyLeaveDialog(loader: () => Promise<Component | { default: Component }>, timeout = 10_000): Component {
  return defineAsyncComponent({ loader, errorComponent: AskWithoutDialog, timeout });
}
