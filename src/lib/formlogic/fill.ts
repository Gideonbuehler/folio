/**
 * Filling in: gives the inputs pdf.js puts on a page the behavior their field's
 * rules ask for. While a field is edited it holds the plain value; left, it
 * shows the formatted one. What doesn't fit is said right under the field, and
 * stays as typed.
 */
import { editText } from './format';
import type { FormField, FormModel } from './model';

type TextInput = HTMLInputElement | HTMLTextAreaElement;

const isText = (el: Element): el is TextInput => el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && (el.type === 'text' || el.type === 'password'));

/** The message under a field. It sits on the page, not in the layer, which turns with rotated pages. */
class Note {
  private box: HTMLElement | null = null;
  constructor(private readonly el: HTMLElement) {}
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Shows the message; with `ms`, only that long. The field stays marked. */
  show(text: string, invalid: boolean, ms = 0) {
    clearTimeout(this.timer);
    if (ms) this.timer = setTimeout(() => this.fold(), ms);
    const page = this.el.closest('.annotationLayer')?.parentElement;
    if (!page) return;
    if (!this.box) {
      this.box = document.createElement('div');
      this.box.className = 'field-note';
      this.box.id = `field-note-${this.el.dataset.elementId}`;
      this.box.setAttribute('role', 'status');
    }
    if (this.box.textContent !== text) this.box.textContent = text;
    this.box.classList.toggle('invalid', invalid);
    if (!this.box.isConnected) page.append(this.box);
    const p = page.getBoundingClientRect();
    const r = this.el.getBoundingClientRect();
    const below = r.bottom + 30 < p.bottom;
    this.box.style.left = `${Math.max(0, ((r.left - p.left) / p.width) * 100)}%`;
    this.box.style.top = below ? `${((r.bottom - p.top) / p.height) * 100}%` : '';
    this.box.style.bottom = below ? '' : `${((p.bottom - r.top) / p.height) * 100}%`;
    this.el.setAttribute('aria-describedby', this.box.id);
    if (invalid) this.el.setAttribute('aria-invalid', 'true');
    else this.el.removeAttribute('aria-invalid');
  }
  /** Takes the message away so it doesn't cover the next field. */
  fold() {
    clearTimeout(this.timer);
    this.box?.remove();
    this.el.removeAttribute('aria-describedby');
  }
  hide() {
    this.fold();
    this.el.removeAttribute('aria-invalid');
  }
}

function attachText(el: TextInput, f: FormField, model: FormModel, signal: AbortSignal) {
  const note = new Note(el);
  /** Says what is wrong with the value, for a while: left standing it would cover the fields below. */
  const say = (ms = 4000) => {
    const problem = model.problem(f);
    if (problem) note.show(problem, true, ms);
    else note.hide();
  };
  const active = () => document.activeElement === el;
  const paint = () => {
    if (active()) return;
    const v = model.shown(f);
    if (el.value !== v) el.value = v;
    // A read-only field is a picture of its value until that changes.
    if (el.disabled) el.closest('section')?.classList.add('sandboxModified');
    say();
  };
  if (model.touched(f)) paint();

  let pressed = false;
  el.addEventListener('pointerdown', () => (pressed = true), { signal });
  el.addEventListener(
    'focus',
    () => {
      if (f.format && !model.problem(f)) {
        const v = editText(f.format, model.raw(f));
        if (el.value !== v) {
          el.value = v;
          if (!pressed) el.select();
        }
      }
      pressed = false;
      say(0);
    },
    { signal },
  );
  el.addEventListener('pointerenter', () => !active() && model.problem(f) && say(0), { signal });
  el.addEventListener('pointerleave', () => !active() && note.fold(), { signal });
  // The browser stops at the limit without a word.
  let over = false;
  el.addEventListener(
    'beforeinput',
    (e) => {
      over = false;
      const added = (e as InputEvent).data;
      if (!f.maxLength || !added) return;
      const kept = el.value.length - Math.abs((el.selectionEnd ?? 0) - (el.selectionStart ?? 0));
      over = kept + added.length > f.maxLength;
      if (over) note.show(`At most ${f.maxLength} character${f.maxLength === 1 ? '' : 's'}`, false);
    },
    { signal },
  );
  el.addEventListener(
    'input',
    () => {
      const p = model.type(f, el.value);
      if ('problem' in p && !p.partial) note.show(p.problem, true);
      else if (!over) note.hide();
    },
    { signal },
  );
  el.addEventListener('blur', () => (note.hide(), paint(), say()), { signal });
  el.addEventListener(
    'keydown',
    (e) => {
      if ((e as KeyboardEvent).key === 'Enter' && el instanceof HTMLInputElement) el.blur();
    },
    { signal },
  );
  signal.addEventListener('abort', () => note.hide());
  return paint;
}

/**
 * Hooks up the inputs of a page's annotation layer. Returns what undoes it.
 * `onUnfollowed` is called once, at the first change in a form with
 * calculations Folio can't carry out, with those fields' names.
 */
export function attachForm(layer: HTMLElement, model: FormModel, onUnfollowed: (names: string[]) => void = () => {}): () => void {
  const stop = new AbortController();
  const { signal } = stop;
  const paints = new Map<string, (() => void)[]>();
  for (const el of layer.querySelectorAll<HTMLElement>('[data-element-id]')) {
    const f = model.byWidget.get(el.dataset.elementId!);
    if (!f) continue;
    if (f.type === 'text' && isText(el)) paints.set(f.name, [...(paints.get(f.name) ?? []), attachText(el, f, model, signal)]);
    else el.addEventListener('change', () => model.changed([f.name]), { signal });
  }
  const unwatch = model.watch((changed) => {
    for (const name of changed) paints.get(name)?.forEach((p) => p());
    if (!model.unfollowed.length || model.warned) return;
    model.warned = true;
    onUnfollowed(model.unfollowed);
  });
  return () => {
    unwatch();
    stop.abort();
  };
}
