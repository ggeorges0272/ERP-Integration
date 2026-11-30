// DOM-Bausteine: Elemente bauen, Formulare lesen, Meldungen anzeigen.

export type Child = Node | string | number | null | undefined | false;
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, any> = {},
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') (el as HTMLInputElement).value = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export let toastTimer: number | undefined;
export function toast(msg: string, isError = false) {
  const t = document.getElementById('toast')!;
  t.textContent = msg;
  t.className = `toast${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.add('hidden'), isError ? 7000 : 3500);
}

/** Führt eine Aktion aus und zeigt Fehler verständlich an. */
export async function run<T>(fn: () => Promise<T>, success?: string): Promise<T | undefined> {
  try {
    const r = await fn();
    if (success) toast(success);
    return r;
  } catch (e) {
    toast(String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true);
    return undefined;
  }
}

export function field(label: string, input: HTMLElement) {
  return h('label', {}, label, input);
}

/** Feld über die volle Breite eines Formularrasters. */
export function wide<T extends HTMLElement>(el: T): T {
  el.classList.add('wide');
  return el;
}

export function readForm(root: HTMLElement): Record<string, string> {
  const out: Record<string, string> = {};
  root.querySelectorAll<HTMLInputElement>('[name]').forEach((el) => (out[el.name] = el.value));
  return out;
}
