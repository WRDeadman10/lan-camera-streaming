/**
 * @file floating-bar.js
 * Lets the remote control buttons float over the page: they can be dragged anywhere and the place is remembered, like the
 * connection bar of Microsoft's Remote Desktop app for Android.
 */

const PositionStorageKey = 'lancam_controls_position';
const DragSlopPx = 8; // a finger is never quite still, so less than this is a tap on the button
const EdgeMarginPx = 8;
const DefaultPosition = { x: 0.5, y: 0 }; // top of the screen, in the middle

export class FloatingBar {
  /**
   * @param {Object} options
   * @param {HTMLElement[]} options.elements - Shown in turn at the same place, for example open and collapsed.
   * @param {function(): { left: number, top: number, width: number, height: number }} options.getArea - Visible part of the page
   */
  constructor({ elements, getArea }) {
    this.elements = elements;
    this.getArea = getArea;
    this.position = this._loadPosition(); // share of the free space that is on the left and above
    this.drag = null;
    this.hasDragged = false;
    for (const element of elements) {
      this._bindDrag(element);
    }
    window.addEventListener('resize', () => this.place());
  }

  /**
   * @private
   * @returns {{ x: number, y: number }}
   */
  _loadPosition() {
    try {
      const { x, y } = JSON.parse(window.localStorage.getItem(PositionStorageKey)) || {};
      const isShare = (value) => typeof value === 'number' && value >= 0 && value <= 1;
      return isShare(x) && isShare(y) ? { x, y } : DefaultPosition;
    } catch (err) {
      console.warn('[Controls] The saved position cannot be read:', err.message);
      return DefaultPosition;
    }
  }

  /**
   * @private
   */
  _savePosition() {
    try {
      window.localStorage.setItem(PositionStorageKey, JSON.stringify(this.position));
    } catch (err) {
      console.warn('[Controls] The position cannot be saved:', err.message); // private browsing
    }
  }

  /**
   * The part of the area the upper left corner of an element can be in.
   * @private
   * @param {HTMLElement} element
   */
  _getFreeSpace(element) {
    const area = this.getArea();
    return {
      left: area.left + EdgeMarginPx,
      top: area.top + EdgeMarginPx,
      width: Math.max(0, area.width - element.offsetWidth - 2 * EdgeMarginPx),
      height: Math.max(0, area.height - element.offsetHeight - 2 * EdgeMarginPx)
    };
  }

  /**
   * Put the elements at their place in the visible area, after they were shown or the area changed.
   */
  place() {
    for (const element of this.elements) {
      const space = this._getFreeSpace(element);
      element.style.left = `${Math.round(space.left + this.position.x * space.width)}px`;
      element.style.top = `${Math.round(space.top + this.position.y * space.height)}px`;
    }
  }

  /**
   * @private
   * @param {HTMLElement} element
   */
  _bindDrag(element) {
    element.addEventListener('pointerdown', (e) => {
      this.hasDragged = false;
      if (!e.isPrimary || e.button !== 0) {
        return;
      }
      // At once, because a fast mouse leaves the bar before its first move. On the button itself, which still gets the click.
      (e.target.closest('button') || element).setPointerCapture(e.pointerId);
      const rect = element.getBoundingClientRect();
      this.drag = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, offsetX: e.clientX - rect.left, offsetY: e.clientY - rect.top };
    });

    const followPointer = (e) => {
      if (!this.drag || e.pointerId !== this.drag.pointerId) {
        return;
      }
      if (!this.hasDragged) {
        if (Math.hypot(e.clientX - this.drag.startX, e.clientY - this.drag.startY) < DragSlopPx) {
          return;
        }
        this.hasDragged = true;
        element.classList.add('dragging');
      }
      const space = this._getFreeSpace(element);
      const toShare = (value, size) => (size > 0 ? Math.max(0, Math.min(1, value / size)) : 0.5);
      this.position = {
        x: toShare(e.clientX - this.drag.offsetX - space.left, space.width),
        y: toShare(e.clientY - this.drag.offsetY - space.top, space.height)
      };
      this.place();
    };
    element.addEventListener('pointermove', followPointer);

    const endDrag = (e) => {
      if (!this.drag || e.pointerId !== this.drag.pointerId) {
        return;
      }
      this.drag = null;
      element.classList.remove('dragging');
      if (this.hasDragged) {
        this._savePosition();
      }
    };
    element.addEventListener('pointerup', (e) => {
      followPointer(e);
      endDrag(e);
    });
    element.addEventListener('pointercancel', endDrag);

    // Letting go after a drag is not a press of the button under the finger. A click by the keyboard has no detail.
    element.addEventListener('click', (e) => {
      if (this.hasDragged && e.detail > 0) {
        e.preventDefault();
        e.stopPropagation();
      }
      this.hasDragged = false;
    }, true);
  }
}
