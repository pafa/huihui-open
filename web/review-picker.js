// A native disclosure keeps both the selected text and its menu in the page's font.
export function reviewPicker(key, label, choices, value) {
  const options = Object.entries(choices).map(([id, text]) =>
    `<button type="button" role="menuitemradio" aria-checked="${id === value}" tabindex="-1" data-choice="${id}">
      <span>${text}</span><svg class="icon" aria-hidden="true"><use href="#check-icon"/></svg></button>`).join('');
  return `<review-picker><details data-picker="${key}"><summary data-control="${key}" aria-label="${label}，${choices[value]}" aria-haspopup="menu" aria-controls="rv-menu-${key}">
    <span>${choices[value]}</span><svg class="icon" aria-hidden="true"><use href="#chevron-down"/></svg></summary>
    <div role="menu" id="rv-menu-${key}" aria-label="${label}">${options}</div></details></review-picker>`;
}

class ReviewPicker extends HTMLElement {
  connectedCallback() {
    const details = this.querySelector('details');
    const trigger = details.querySelector('summary');
    const options = Array.from(details.querySelectorAll('[role="menuitemradio"]'));
    const selected = () => options.find(button => button.getAttribute('aria-checked') === 'true');
    details.ontoggle = () => {
      if (details.open && this.isConnected) {
        this.positionMenu();
        document.addEventListener('pointerdown', this, true);
        document.addEventListener('scroll', this, true);
        window.addEventListener('resize', this);
        window.visualViewport?.addEventListener('resize', this);
        if (document.activeElement === trigger) selected()?.focus({preventScroll:true});
      } else {
        this.removeListeners();
      }
    };
    this.onfocusout = event => {
      if (!this.contains(event.relatedTarget)) details.open = false;
    };
    this.onkeydown = event => {
      const key = event.key;
      if (details.open && (key === 'Escape' || key === 'Tab')) {
        details.open = false;
        trigger.focus({preventScroll:true});
        if (key === 'Escape') event.preventDefault();
        return;
      }
      if (!['ArrowDown','ArrowUp','Home','End'].includes(key)) return;
      if (!details.open && (key === 'Home' || key === 'End')) return;
      event.preventDefault();
      if (!details.open) {
        details.open = true;
        selected()?.focus({preventScroll:true});
        return;
      }
      const index = options.indexOf(document.activeElement);
      const next = key === 'Home' ? 0 : key === 'End' ? options.length - 1
        : (index + (key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      options[next].focus();
    };
  }

  positionMenu() {
    const trigger = this.querySelector('summary').getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop || 0;
    const bottom = top + (viewport?.height || document.documentElement.clientHeight);
    const below = bottom - trigger.bottom - 8, above = trigger.top - top - 8;
    const menu = this.querySelector('[role="menu"]');
    const up = below < menu.scrollHeight + 2 && above > below;
    this.toggleAttribute('opens-up', up);
    this.style.setProperty('--rv-menu-space', Math.max(0, up ? above : below) + 'px');
  }

  handleEvent(event) {
    if (event.type === 'pointerdown') {
      if (!this.contains(event.target)) this.querySelector('details').open = false;
    } else {
      this.positionMenu();
    }
  }

  removeListeners() {
    document.removeEventListener('pointerdown', this, true);
    document.removeEventListener('scroll', this, true);
    window.removeEventListener('resize', this);
    window.visualViewport?.removeEventListener('resize', this);
  }

  disconnectedCallback() {
    this.removeListeners();
  }
}

customElements.define('review-picker', ReviewPicker);
