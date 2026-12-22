import type { InputState } from './types';

export type VirtualControlKey = 'left' | 'right' | 'pedal' | 'brake' | 'crouch' | 'boost' | 'manual';

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export class Controls {
  keys = new Set<string>();
  enabled = true;
  private virtual: Record<VirtualControlKey, boolean> = {
    left: false,
    right: false,
    pedal: false,
    brake: false,
    crouch: false,
    boost: false,
    manual: false,
  };
  private virtualTrick = 0;

  constructor(onAction: (action: string) => void) {
    window.addEventListener('keydown', e => {
      if (isTypingTarget(e.target)) {
        if (e.code === 'Escape') onAction('escape-input');
        return;
      }
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'].includes(e.code)) e.preventDefault();
      this.keys.add(e.code);
      if (!e.repeat) {
        if (e.code === 'Enter') onAction('start');
        if (e.code === 'Escape' || e.code === 'KeyP') onAction('pause');
        if (e.code === 'KeyR') onAction('restart');
        if (e.code === 'KeyM') onAction('mute');
        if (e.code === 'KeyF') onAction('effects');
        if (e.code === 'KeyV') onAction('weather');
        if (e.code === 'KeyE' || e.code === 'Tab') onAction('camera');
        if (e.code === 'KeyG') onAction('set-marker');
        if (e.code === 'KeyB') onAction('warp-marker');
        if (e.code === 'KeyO') onAction('photo-mode');
        if (e.code === 'KeyH') onAction('watch-replay');
      }
    });
    window.addEventListener('keyup', e => this.keys.delete(e.code));
    window.addEventListener('blur', () => {
      this.keys.clear();
      this.clearVirtual();
      onAction('blur');
    });
  }

  setVirtualControl(key: VirtualControlKey, active: boolean): void {
    this.virtual[key] = active;
  }

  setVirtualTrick(trickId: number): void {
    this.virtualTrick = trickId;
  }

  clearVirtual(): void {
    this.virtual.left = false;
    this.virtual.right = false;
    this.virtual.pedal = false;
    this.virtual.brake = false;
    this.virtual.crouch = false;
    this.virtual.boost = false;
    this.virtual.manual = false;
    this.virtualTrick = 0;
  }

  read(): InputState {
    if (isTypingTarget(document.activeElement)) {
      return {
        steer: 0,
        pedal: false,
        brake: false,
        crouch: false,
        hop: false,
        boost: false,
        manual: false,
        trick: 0,
      };
    }
    const k = this.keys;
    const v = this.virtual;
    const right = k.has('KeyD') || k.has('ArrowRight') || v.right;
    const left = k.has('KeyA') || k.has('ArrowLeft') || v.left;
    return {
      steer: Number(right) - Number(left),
      pedal: k.has('KeyW') || k.has('ArrowUp') || v.pedal,
      brake: k.has('KeyS') || k.has('ArrowDown') || v.brake,
      crouch: k.has('Space') || v.crouch,
      hop: false,
      boost: k.has('ShiftLeft') || k.has('ShiftRight') || v.boost,
      manual: k.has('KeyC') || v.manual,
      trick: [1, 2, 3, 4, 5, 6, 7, 8, 9].find(n => k.has(`Digit${n}`)) || (k.has('Digit0') ? 10 : this.virtualTrick),
    };
  }
}
