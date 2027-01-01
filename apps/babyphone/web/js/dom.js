export const $ = (id) => document.getElementById(id);

// Setzt Text nur bei Änderung, damit Vorlesehilfen nicht ständig neu beginnen
export function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

export function setIcon(use, name) {
  if (use.getAttribute('href') !== `#i-${name}`) use.setAttribute('href', `#i-${name}`);
}

// Auswahl als Reihe von Knöpfen: options = [[wert, text], …]
export function buildChips(container, name, options, onPick) {
  for (const [value, text] of options) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.value = String(value);
    input.addEventListener('change', () => onPick(value));
    const span = document.createElement('span');
    span.textContent = text;
    label.append(input, span);
    container.append(label);
  }
}

export function pickChip(container, value) {
  for (const input of container.querySelectorAll('input')) input.checked = input.value === String(value);
}
