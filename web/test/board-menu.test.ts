import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import BoardMenu from '../src/components/BoardMenu.vue';
import { docs, healthy } from './fixtures';
import { fakeFetch } from './fake-fetch';
import { harness } from './harness';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  history.replaceState(null, '', '/');
});

const BOARDS = [
  { id: 'b_home', name: 'Home' },
  { id: 'b_alpaca', name: 'Alpaca Homepage' },
];

function setup(role = 'owner', boards = BOARDS, on = 'b_alpaca') {
  const h = harness(docs(healthy));
  h.session.state.user = { id: 'u1', username: 'me', role };
  h.board.state.boards = boards;
  h.board.state.boardId = on;
  const w = h.mountIn(BoardMenu);
  return { ...h, w };
}

const items = () => [...document.querySelectorAll<HTMLElement>('.menu-pop [role^="menuitem"]')];
const open = async (w: ReturnType<typeof setup>['w']) => {
  await w.find('button[aria-haspopup="menu"]').trigger('click');
  await flushPromises();
};

describe('board menu', () => {
  it('lists every board, marks the one on screen and which is Home', async () => {
    const { w } = setup();
    const trigger = w.find('button[aria-haspopup="menu"]');
    expect(trigger.attributes('aria-label')).toBe('Boards: Alpaca Homepage');
    expect(trigger.text()).toContain('Alpaca Homepage');
    await open(w);
    const radios = items().filter((i) => i.getAttribute('role') === 'menuitemradio');
    expect(radios.map((i) => i.textContent?.trim())).toEqual(['HomeHome', 'Alpaca Homepage']);
    expect(radios.map((i) => i.getAttribute('aria-checked'))).toEqual(['false', 'true']);
    // Home opens at /, the others at their own path.
    expect(radios.map((i) => i.getAttribute('href'))).toEqual(['/', '/boards/b_alpaca']);
    radios[0]!.click();
    await flushPromises();
    expect(location.pathname).toBe('/');
    expect(document.querySelector('.menu-pop')).toBeNull();
  });

  it('makes the board on screen Home for admins', async () => {
    const hub = fakeFetch({ 'POST /api/boards/b_alpaca/home': { status: 200, body: { boards: [BOARDS[1], BOARDS[0]] } } });
    history.replaceState(null, '', '/boards/b_alpaca');
    const { w, board, ui } = setup();
    await open(w);
    const make = items().find((i) => i.textContent?.includes('Make'))!;
    expect(make.textContent?.trim()).toBe('Make “Alpaca Homepage” Home');
    make.click();
    await flushPromises();
    expect(hub.last('POST', '/api/boards/b_alpaca/home')).toBeTruthy();
    expect(board.state.boards.map((b) => b.id)).toEqual(['b_alpaca', 'b_home']);
    expect(location.pathname).toBe('/');
    expect(ui.state.toasts.at(-1)?.text).toBe('“Alpaca Homepage” is now Home: it opens first.');
  });

  it('offers Make Home only to board editors, and not on Home itself', async () => {
    const viewer = setup('viewer');
    await open(viewer.w);
    expect(items().some((i) => i.textContent?.includes('Make'))).toBe(false);
    viewer.w.unmount();
    document.body.innerHTML = '';

    const onHome = setup('owner', BOARDS, 'b_home');
    await open(onHome.w);
    expect(items().some((i) => i.textContent?.includes('Make'))).toBe(false);
  });

  it('stays out of the way with a single board', () => {
    const { w } = setup('owner', [BOARDS[0]!], 'b_home');
    expect(w.find('button[aria-haspopup="menu"]').exists()).toBe(false);
  });
});
