'use strict';

// The one sign that an agent is working: four small bars, moving. The same in the
// chat, its tab, the top bar and the Sessions column, so it reads as one thing.
window.HuskWorkingBars = (cls) => {
  const bars = document.createElement('span');
  bars.className = `working-bars${cls ? ` ${cls}` : ''}`;
  bars.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 4; i++) bars.appendChild(document.createElement('i'));
  return bars;
};
